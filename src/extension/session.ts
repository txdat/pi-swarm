import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type BoardPost, BoardStore } from "../board/board-store.ts";
import { LIVE_WORKER_STATES } from "../runtime/live-workers.ts";
import { SwarmOrchestrator } from "../runtime/orchestrator.ts";
import { type RosterMember, RosterStore } from "../runtime/roster.ts";
import { createWorkerTools } from "../runtime/tools.ts";
import { type SessionFactory, WorkerRuntime } from "../runtime/worker-runtime.ts";
import type { WorkerExtensions } from "../runtime/worker-session.ts";
import { WorkspaceManager } from "../workspace/workspace-manager.ts";
import { StallWatchdog, type WatchdogScheduler } from "./watchdog.ts";

/** The 5 s grace deadline `CT-4` gives a worker session to abort before it is force-disposed. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;

const COORDINATOR = "coordinator";
const MAIN_CHANNEL = "main";
const SWARM_DIR = "swarm";
const SAFE_ID = /[^A-Za-z0-9_-]/g;

/**
 * Whether a post names `member`, the board's own `@name` or `@all` rule, minus the post's author:
 * a member is never its own addressee, so its own post never reaches it.
 */
const mentions = (post: BoardPost, member: string): boolean =>
  post.member !== member && (post.mentions.includes(member) || post.mentions.includes("all"));

/**
 * The board's channel rule, restated where the post observer applies it: a monitor and the
 * coordinator see every channel, `main` reaches every member, and any other member sees the
 * channels it was given.
 */
const visibleTo = (member: RosterMember, channel: string): boolean =>
  member.role === "monitor" ||
  member.role === "coordinator" ||
  channel === MAIN_CHANNEL ||
  member.channels.includes(channel);

export interface ModelRef {
  provider: string;
  id: string;
}

export interface SwarmSessionOptions {
  /** The Pi agent directory the swarm state lives under. */
  agentDir: string;
  /** The coordinator's own working directory, which an `inherit` worker shares. */
  cwd: string;
  /** `ctx.sessionManager.getSessionId()`; it names the swarm directory. */
  sessionId: string;
  /** `ctx.sessionManager.getSessionFile()`, read whenever a coordinator fork asks for the file. */
  coordinatorSessionFile?: () => string | undefined;
  /** The models a spawn or switch may choose. */
  availableModels: () => readonly ModelRef[];
  /** Every model known to the host, for the `all` variant of `models`. */
  allModels: () => readonly ModelRef[];
  /** The models the host scoped this session to; empty when it scopes nothing. */
  scopedModels: () => readonly ModelRef[];
  /** The coordinator's current model ref, persisted on its roster row. */
  coordinatorModel: string | null;
  /** The live workers one swarm may hold at once; the runtime's default applies when omitted. */
  maxLiveWorkers?: number;
  /**
   * How long a worker may stay `waiting` before its session is disposed and it is suspended; in
   * milliseconds, where `0` or an absent value never suspends one.
   */
  idleTimeoutMs?: number;
  /** The host's own model switch; `false` when the ref has no configured credentials. */
  setCoordinatorModel: (ref: string) => Promise<boolean>;
  modelRuntime?: ModelRuntime;
  createSession?: SessionFactory;
  workerExtensions?: WorkerExtensions;
  /** The stall watchdog's tick interval; defaults to `DEFAULT_WATCHDOG_INTERVAL_MS`. */
  watchdogIntervalMs?: number;
  /** The timer seam the watchdog schedules through; defaults to the Node scheduler. */
  watchdogScheduler?: WatchdogScheduler;
  shutdownTimeoutMs: number;
  /** Report a recovered state file; the host decides whether the user can see it. */
  notify: (message: string, type: "info" | "warning" | "error") => void;
  /** Hand the coordinator its board wake, as the host's custom message. */
  wakeCoordinator: (posts: readonly BoardPost[]) => void;
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The directory one Pi session's swarm state lives in. The session id is Pi's, but it still names a
 * path, so every character outside `[A-Za-z0-9_-]` becomes `_`: the mapping is deterministic for
 * the reload that must find the same state, and no id can place a write outside `swarm/`.
 */
export const swarmDirFor = (agentDir: string, sessionId: string): string =>
  path.join(agentDir, SWARM_DIR, sessionId.replace(SAFE_ID, "_"));

/**
 * The board's view of one roster member. The state is the roster's own, untranslated, so a row
 * reports the same state `swarm({ action: "status" })` reports for that member at that moment,
 * `spawning` included; no member state is derived here. The spawner and depth travel with it, so the
 * board's one projection can report the spawn tree from either table.
 */
const boardMember = (member: RosterMember) => ({
  name: member.name,
  role: member.role,
  state: member.state,
  model: member.model,
  channels: [...member.channels],
  spawner: member.spawner,
  depth: member.depth,
});

/** Whether nothing is left at target: a path that is there but unreadable is not absent. */
const absent = async (target: string): Promise<boolean> => {
  try {
    await stat(target);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

/** Move one unreadable state file aside so a clean store can be opened without losing the bytes. */
const backup = async (file: string): Promise<void> => {
  await rename(file, `${file}.bak`);
};

/**
 * The roster for one swarm, backed up and replaced when its file cannot be read. Recovery is the
 * caller's job because `RosterStore` must never destroy the only copy of a swarm (CT-4).
 */
const openRoster = async (
  options: SwarmSessionOptions,
  swarmDir: string,
  onChange: () => void,
): Promise<RosterStore> => {
  try {
    return await RosterStore.open({
      swarmDir,
      coordinatorModel: options.coordinatorModel,
      onChange,
    });
  } catch (error) {
    const file = path.join(swarmDir, "roster.json");
    try {
      await backup(file);
    } catch {
      throw error;
    }
    options.notify(
      `pi-swarm: moved the unreadable ${path.basename(file)} to ${path.basename(file)}.bak; starting with an empty roster (${detail(error)})`,
      "warning",
    );
    return RosterStore.open({ swarmDir, coordinatorModel: options.coordinatorModel, onChange });
  }
};

const openBoard = async (
  options: SwarmSessionOptions,
  swarmDir: string,
  members: () => readonly ReturnType<typeof boardMember>[],
  onWake: (member: string, posts: BoardPost[]) => void,
  onPost: (post: BoardPost, deliversTo: string | undefined) => readonly string[] | undefined,
): Promise<BoardStore> => {
  const open = () => BoardStore.open({ swarmDir, members, onWake, onPost });
  try {
    return await open();
  } catch (error) {
    const file = path.join(swarmDir, "board.jsonl");
    try {
      await backup(file);
    } catch {
      throw error;
    }
    options.notify(
      `pi-swarm: moved the unreadable ${path.basename(file)} to ${path.basename(file)}.bak; starting with an empty board (${detail(error)})`,
      "warning",
    );
    return open();
  }
};

/**
 * One Pi session's swarm: the persisted roster and board, the runtime behind their members, and the
 * orchestrator the coordinator tools call. It opens once in `session_start`, restores the persisted
 * swarm, and closes once in `session_shutdown`; every store and session it owns lives exactly that
 * long, so two extension instances never share a roster.
 */
export class SwarmSession {
  readonly swarmDir: string;
  readonly roster: RosterStore;
  readonly board: BoardStore;
  readonly workspace: WorkspaceManager;
  readonly runtime: WorkerRuntime;
  readonly orchestrator: SwarmOrchestrator;
  /** The stall watchdog; the extension starts and stops it with swarm activation. */
  readonly watchdog: StallWatchdog;
  /** Whether a swarm was already running when this session opened, which activates its tools. */
  readonly active: boolean;
  readonly #shutdownTimeoutMs: number;
  readonly #listeners: Set<() => void>;
  #closed = false;

  private constructor(input: {
    swarmDir: string;
    roster: RosterStore;
    board: BoardStore;
    workspace: WorkspaceManager;
    runtime: WorkerRuntime;
    orchestrator: SwarmOrchestrator;
    watchdog: StallWatchdog;
    active: boolean;
    shutdownTimeoutMs: number;
    listeners: Set<() => void>;
  }) {
    this.swarmDir = input.swarmDir;
    this.roster = input.roster;
    this.board = input.board;
    this.workspace = input.workspace;
    this.runtime = input.runtime;
    this.orchestrator = input.orchestrator;
    this.watchdog = input.watchdog;
    this.active = input.active;
    this.#shutdownTimeoutMs = input.shutdownTimeoutMs;
    this.#listeners = input.listeners;
  }

  /**
   * One call per board post and committed roster write, until the returned function is invoked.
   * The UI subscribes here instead of polling, so a change reaches a mounted panel as it happens.
   */
  watch(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  static async open(options: SwarmSessionOptions): Promise<SwarmSession> {
    const swarmDir = swarmDirFor(options.agentDir, options.sessionId);
    // A display listener may redraw during any write, so a throw is contained here rather than
    // surfacing as a failed post or a failed roster mutation.
    const listeners = new Set<() => void>();
    const changed = (): void => {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A display listener must never fail the write that announced the change.
        }
      }
    };
    const roster = await openRoster(options, swarmDir, changed);

    // A worker that was live when Pi ended has no session now. Mark it stopped before the board and
    // the runtime read the roster, so a mention is what revives it, never a stale `working` row.
    // The states healed are the ones that hold a worker slot: no session backs a row at open, so a
    // `spawning` row left by a crash is as live as a `working` one and must free its slot too.
    // The park point is cleared in the same write: the board this run opened holds no park for a
    // crashed member, and a point left on the row would have the restore below re-park the member
    // behind a mention its park already consumed, delivering it twice.
    for (const member of roster.members()) {
      if (member.role === COORDINATOR) continue;
      if (!LIVE_WORKER_STATES.has(member.state)) continue;
      await roster.update(member.name, { state: "stopped", parkedOn: null });
    }

    let runtime: WorkerRuntime | undefined;
    // The watchdog needs the runtime, which needs the board: the board's post observer reaches one
    // that is created later, the same late binding the runtime and orchestrator callbacks use.
    let watchdog: StallWatchdog | undefined;
    // One hand-over per post: the highest post seq each member was handed, written by the board's
    // wake handler for a parked member and by the post observer for a member no park reaches. A
    // single watermark per member is what keeps the two routes from handing over the same post
    // twice, and a high-water mark rather than a set is enough because the board appends and
    // dispatches in seq order and a set would grow without bound.
    const delivered = new Map<string, number>();
    const deliveredFor = (name: string): number => delivered.get(name) ?? 0;
    const board = await openBoard(
      options,
      swarmDir,
      () => roster.members().map(boardMember),
      (member, posts) => {
        // The board dispatches before it calls the post observer, so recording the posts here is
        // what stops the observer handing the same post to this member a second time.
        for (const post of posts) delivered.set(member, Math.max(deliveredFor(member), post.seq));
        if (member === COORDINATOR) {
          // The board consumed this member's wait before calling us, so one post is one wake. The
          // board is the park's only owner, so its consumed subscription is the whole record of that
          // hand-over: no roster row is cleared here, and the next restore parks the coordinator at
          // the point `parkCoordinator` arms after this turn.
          options.wakeCoordinator(posts);
          return;
        }
        if (runtime === undefined) return;
        void runtime.wake(member, posts);
      },
      (post, deliversTo) => {
        changed();
        watchdog?.observe(post);
        // A post its own caller hands to a member is already delivered there: the spawn dispatches
        // its brief itself while the row still reads `spawning`. Recording that hand-over before
        // any route below runs is what keeps the observer from reporting the brief as undelivered
        // and from handing it to the same member a second time.
        if (deliversTo !== undefined) {
          delivered.set(deliversTo, Math.max(deliveredFor(deliversTo), post.seq));
        }
        // One visibility expression for every member, as the board's own rule reads: `main` always
        // reaches a member, a monitor and the coordinator reach every channel, and any other member
        // reaches the channels it was given.
        for (const member of roster.members()) {
          if (post.seq <= deliveredFor(member.name)) continue;
          // A post never reaches the member that wrote it, on this route as on the board's own.
          if (!mentions(post, member.name)) continue;
          if (!visibleTo(member, post.channel)) continue;
          if (member.name !== COORDINATOR) {
            // Only a state in which this runtime owns the member's session can take a post: `waiting`
            // is idle with no park and `working` is mid-turn, both reached through the same `wake`
            // path a park uses. A `spawning` row would race its own brief, a `stopped` member has
            // the park route that revives it, and a `killed` one already warns on the receipt.
            if (runtime === undefined) continue;
            if (member.state !== "working" && member.state !== "waiting") continue;
            delivered.set(member.name, post.seq);
            void runtime.wake(member.name, [post]);
            continue;
          }
          delivered.set(member.name, post.seq);
          options.wakeCoordinator([post]);
        }
        // A directed mention nothing took is reported on this post's receipt instead of looking
        // successful. These are the mentions no route above could reach: an explicit `@<name>` on
        // a channel that member cannot see, or one posted while the member's row still reads
        // `spawning`, which is the interval `spawn` holds it in between adding the row and
        // dispatching the brief. `@all` reports nobody, because a channel is the intended reach of
        // a broadcast, and the board keeps its own `unknown mention` and `killed mention`
        // warnings, so no name is reported twice. Nothing is reported before the runtime exists,
        // when no member can take a post yet.
        if (runtime === undefined) return undefined;
        const warnings: string[] = [];
        for (const name of post.mentions) {
          if (name === "all") continue;
          // At or below the watermark this member already took the post, on either route.
          if (post.seq <= deliveredFor(name)) continue;
          const member = roster.get(name);
          if (member === undefined || member.state === "killed") continue;
          if (!visibleTo(member, post.channel)) {
            warnings.push(
              `mention @${name} not delivered: the post is on channel "${post.channel}", which @${name} does not see`,
            );
            continue;
          }
          // A row that still reads `spawning` has no route: the observer skips it, and the spawn's
          // own dispatch carries only the brief, never a concurrent mention that shares the window.
          // The brief itself is recorded as that member's delivery before this loop runs — the spawn
          // hands it to the member it is spawning — so only a concurrent mention warns here.
          if (member.state === "spawning") {
            warnings.push(
              `mention @${name} not delivered: @${name} is still spawning and cannot take a post yet`,
            );
          }
        }
        return warnings.length === 0 ? undefined : warnings;
      },
    );
    const workspace = new WorkspaceManager({ swarmDir });
    // The bound tools close over the orchestrator the worker runtime is created before, so the
    // factory reads the one the spawn below fills in; a spawn only runs after both exist.
    let orchestrator: SwarmOrchestrator | undefined;
    runtime = await WorkerRuntime.open({
      swarmDir,
      coordinatorCwd: options.cwd,
      roster,
      board,
      workspace,
      ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
      agentDir: options.agentDir,
      ...(options.createSession === undefined ? {} : { createSession: options.createSession }),
      ...(options.workerExtensions === undefined
        ? {}
        : { workerExtensions: options.workerExtensions }),
      ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
      ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      customTools: (name) => {
        if (orchestrator === undefined || runtime === undefined) {
          throw new Error("the worker tools were built before the orchestrator existed");
        }
        return createWorkerTools({ caller: name, orchestrator, runtime });
      },
    });
    const workerRuntime = runtime;
    // A workspace a kill could not remove stays flagged on its row, and an open is the moment the
    // transient obstacle (a lock, a busy path) has most likely cleared and the state is re-read from
    // disk. The retry runs before any park and wake below, so no member is revived into a workspace
    // this open may remove, and it cannot fail the open: `cleanup` reports a failed removal instead
    // of throwing, and the retry then writes nothing.
    await workerRuntime.retryPendingCleanup();
    // The newest post a reload replays decides whether a finished swarm opens dormant: the roster
    // alone cannot tell an active swarm from one the coordinator already posted `[done]` for.
    const restored = board.recentPosts(COORDINATOR, 1).at(-1);
    const stall = new StallWatchdog({
      members: () => roster.members(),
      wake: (name, text) => workerRuntime.tickMonitor(name, text),
      ...(restored === undefined ? {} : { restored }),
      ...(options.watchdogIntervalMs === undefined
        ? {}
        : { intervalMs: options.watchdogIntervalMs }),
      ...(options.watchdogScheduler === undefined ? {} : { scheduler: options.watchdogScheduler }),
    });
    watchdog = stall;
    orchestrator = await SwarmOrchestrator.open({
      swarmDir,
      roster,
      workerRuntime,
      availableModels: options.availableModels,
      allModels: options.allModels,
      scopedModels: options.scopedModels,
      coordinatorModel: options.coordinatorModel,
      ...(options.coordinatorSessionFile === undefined
        ? {}
        : { coordinatorSessionFile: options.coordinatorSessionFile }),
      setCoordinatorModel: options.setCoordinatorModel,
      // The status table `swarm({ action: "status" })` reports is the board's own projection, so the
      // two tables a coordinator reads are one row type assembled in one place.
      memberTable: () => board.memberTable(),
      ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
    });

    // Board waits live in memory only, so a restored swarm must re-register one per surviving
    // member or no mention could ever revive it. A member that was parked re-parks at its park
    // point; any other member parks at the last post it could see, so nothing already handled is
    // replayed as new work. An unread mention found here is dispatched now, which revives the
    // member it mentions.
    for (const member of roster.members()) {
      if (member.state === "killed" || member.state === "spawning") continue;
      const since = member.parkedOn ?? visibleHead(board, member.name);
      const parked = board.wait({ member: member.name, since, mentionsOnly: true });
      if (parked.status === "unread") void workerRuntime.wake(member.name, parked.posts);
    }

    // A row besides the coordinator is the durable activation signal: the roster already persists
    // it, so no separate flag can disagree with the rows, and every reload re-derives the answer.
    const active = roster.members().some((member) => member.role !== COORDINATOR);
    return new SwarmSession({
      swarmDir,
      roster,
      board,
      workspace,
      runtime: workerRuntime,
      orchestrator,
      watchdog: stall,
      active,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      listeners,
    });
  }

  /**
   * Park the coordinator as the end of its turn does in `agy`, so a later `@mention` wakes it
   * without an explicit `swarm_wait`. A subscription already in place stays as it is, which is
   * what keeps an explicit `swarm_wait({ since, mentions_only: false })` from being replaced. The
   * park sits at the head the coordinator may see, so no post it was already handed comes back:
   * a post is handed over exactly once, by the board's dispatch or by the post observer.
   */
  async parkCoordinator(): Promise<void> {
    if (this.#coordinatorParked()) return;
    const since = visibleHead(this.board, COORDINATOR);
    // A wait at the visible head has nothing unread behind it, so it always parks. The board is the
    // only record of that park: the settle costs no `roster.json` write, and both status tables
    // report the point from the subscription itself.
    this.board.wait({ member: COORDINATOR, since, mentionsOnly: true });
  }

  /**
   * Whether the board holds a park subscription for the coordinator. Its roster view reports the
   * subscription's `since`, so an explicit wait is visible without reading the store's own map.
   */
  #coordinatorParked(): boolean {
    const status = this.board.readBoard({ member: COORDINATOR, status: true });
    if (status.kind !== "roster") return false;
    const row = status.members.find((member) => member.name === COORDINATOR);
    return row !== undefined && row.parkedOn !== null;
  }

  /** Stop the watchdog, dispose the worker pool within the grace deadline, then close the board. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    // The timer goes first: a tick that started after the runtime's shutdown began would prompt a
    // disposed session, and Pi must not wait on an interval that no longer has work.
    this.watchdog.dispose();
    await this.runtime.shutdown(this.#shutdownTimeoutMs);
    await this.board.close();
  }

  /**
   * Remove this session's swarm directory: every managed workspace the roster still records, then
   * the directory itself. The ordering is the invariant — the roster is the only record of a
   * managed workspace's Git registration, so a registration pruned after the removal could no
   * longer be named by anything. Nothing here writes a roster row: the existence check is the
   * caller's and the managed/inherit/containment rule stays the workspace manager's, so no rule is
   * written twice and every record survives a quit that had to keep the directory.
   */
  async discard(): Promise<void> {
    const key = path.basename(this.swarmDir);
    // The guard is structural rather than a recomputed key: `swarmDirFor` rewrites every character
    // outside `[A-Za-z0-9_-]`, so the directory it builds is always exactly one plain segment under
    // `<agentDir>/swarm`. Stating that shape at the one place that deletes keeps a future change to
    // the mapping from turning this into the removal of a whole `agentDir`; `rm` on a symlink
    // removes the link, never its target.
    if (path.basename(path.dirname(this.swarmDir)) !== SWARM_DIR) return;
    if (key === "" || key === "." || key === "..") return;
    try {
      for (const member of this.roster.members()) {
        const record = member.workspaceRecord;
        if (record === null) continue;
        // Absence is the one result that means no removal is left. A path that exists but cannot be
        // read is still a registration to prune, so it goes to the manager, which reports what it
        // could not remove instead of throwing.
        if (await absent(record.path)) continue;
        // A removal that cannot finish keeps the whole directory: this row is the only record of a
        // workspace that is still registered, and a later quit retries it.
        const cleaned = await this.workspace.cleanup(member.name, record);
        if (cleaned.status === "cleanup_pending") return;
      }
      await rm(this.swarmDir, { recursive: true, force: true });
    } catch {
      // Pi is already tearing this session down, so nothing here can reach a user, and a directory
      // left behind is one a later quit removes.
    }
  }
}

/** The seq of the last post a member may see; it is where a restore parks a member that was live. */
const visibleHead = (board: BoardStore, member: string): number => {
  // Reading here must not look like a read by the member: a restore parks it at the head without
  // moving the position its own reads recorded.
  const recent = board.recentPosts(member, 1);
  return recent.at(-1)?.seq ?? 0;
};
