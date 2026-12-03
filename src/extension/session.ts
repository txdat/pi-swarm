import { rename } from "node:fs/promises";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { type BoardPost, BoardStore, type MemberState } from "../board/board-store.ts";
import { SwarmOrchestrator } from "../runtime/orchestrator.ts";
import { type RosterMember, RosterStore } from "../runtime/roster.ts";
import { createWorkerTools } from "../runtime/tools.ts";
import { type SessionFactory, WorkerRuntime } from "../runtime/worker-runtime.ts";
import { WorkspaceManager } from "../workspace/workspace-manager.ts";
import { StallWatchdog, type WatchdogScheduler } from "./watchdog.ts";

/** The 5 s grace deadline `CT-4` gives a worker session to abort before it is force-disposed. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;

const COORDINATOR = "coordinator";
const MAIN_CHANNEL = "main";
const SWARM_DIR = "swarm";
const SAFE_ID = /[^A-Za-z0-9_-]/g;

/** Whether a post names `member`, the board's own `@name` or `@all` rule. */
const mentions = (post: BoardPost, member: string): boolean =>
  post.mentions.includes(member) || post.mentions.includes("all");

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
  /** The host's own model switch; `false` when the ref has no configured credentials. */
  setCoordinatorModel: (ref: string) => Promise<boolean>;
  modelRuntime?: ModelRuntime;
  createSession?: SessionFactory;
  workerExtensions?: "load" | "none";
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

const boardMember = (member: RosterMember) => ({
  name: member.name,
  role: member.role,
  state: (member.state === "spawning" ? "working" : member.state) as MemberState,
  model: member.model,
  channels: [...member.channels],
});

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
  onPost: (post: BoardPost) => void,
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
    for (const member of roster.members()) {
      if (member.role === COORDINATOR) continue;
      if (member.state !== "working" && member.state !== "waiting") continue;
      await roster.update(member.name, { state: "stopped" });
    }

    let runtime: WorkerRuntime | undefined;
    // The watchdog needs the runtime, which needs the board: the board's post observer reaches one
    // that is created later, the same late binding the runtime and orchestrator callbacks use.
    let watchdog: StallWatchdog | undefined;
    // The highest post seq the coordinator has been handed, so no post reaches it twice. The board
    // hands a post to a parked member only, so a mention that lands while the coordinator runs with
    // no park would reach nobody; the post observer below hands that one over and records it, and
    // the settle's park at the head then sits behind a post already delivered.
    const coordinatorWake = { deliveredSeq: 0 };
    const board = await openBoard(
      options,
      swarmDir,
      () => roster.members().map(boardMember),
      (member, posts) => {
        if (member === COORDINATOR) {
          for (const post of posts) {
            coordinatorWake.deliveredSeq = Math.max(coordinatorWake.deliveredSeq, post.seq);
          }
          // The board consumed this member's wait before calling us, so one post is one wake; the
          // park point is cleared so the next restore does not re-park behind an answered post.
          void roster.update(COORDINATOR, { parkedOn: null }).catch(() => undefined);
          options.wakeCoordinator(posts);
          return;
        }
        if (runtime === undefined) return;
        void runtime.wake(member, posts);
      },
      (post) => {
        changed();
        watchdog?.observe(post);
        if (post.seq <= coordinatorWake.deliveredSeq) return;
        if (!mentions(post, COORDINATOR)) return;
        // The board's visibility rule, as the dispatch above applies it: `main` plus the
        // coordinator's own channels; it can never be a monitor, which sees every channel.
        const channels = roster.get(COORDINATOR)?.channels ?? [];
        if (post.channel !== MAIN_CHANNEL && !channels.includes(post.channel)) return;
        coordinatorWake.deliveredSeq = post.seq;
        options.wakeCoordinator([post]);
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
      customTools: (name) => {
        if (orchestrator === undefined || runtime === undefined) {
          throw new Error("the worker tools were built before the orchestrator existed");
        }
        return createWorkerTools({ caller: name, orchestrator, runtime });
      },
    });
    const workerRuntime = runtime;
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
    // A wait at the visible head has nothing unread behind it, so it always parks.
    this.board.wait({ member: COORDINATOR, since, mentionsOnly: true });
    await this.roster.update(COORDINATOR, { parkedOn: since }).catch(() => undefined);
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
}

/** The seq of the last post a member may see; it is where a restore parks a member that was live. */
const visibleHead = (board: BoardStore, member: string): number => {
  // Reading here must not look like a read by the member: a restore parks it at the head without
  // moving the position its own reads recorded.
  const recent = board.recentPosts(member, 1);
  return recent.at(-1)?.seq ?? 0;
};
