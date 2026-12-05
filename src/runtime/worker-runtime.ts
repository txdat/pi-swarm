import path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  type AgentSession,
  type AgentSessionEvent,
  getAgentDir,
  ModelRuntime,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type {
  BoardPost,
  BoardStore,
  ReadBoardInput,
  ReadBoardResult,
  WaitResult,
} from "../board/board-store.ts";
import type {
  CleanupResult,
  WorkspaceManager,
  WorkspaceMode,
  WorkspaceRecord,
} from "../workspace/workspace-manager.ts";
import { SwarmError } from "./errors.ts";
import { DEFAULT_MAX_LIVE_WORKERS, liveWorkerCount } from "./live-workers.ts";
import type { RosterMember, RosterPatch, RosterState, RosterStore } from "./roster.ts";
import {
  type BaseResourceLoaderFactory,
  ResourceLoaderCache,
  reopenWorkerSession,
  type SessionFactory,
  startWorkerSession,
  type WorkerExtensions,
  type WorkerModel,
  type WorkerSessionConfig,
  type WorkerToolFactory,
} from "./worker-session.ts";

export type { SessionFactory, SessionRequest, WorkerToolFactory } from "./worker-session.ts";

export interface WorkerRuntimeOptions {
  swarmDir: string;
  /** The directory an `inherit` worker shares and the repository `share`/`branch` copy from. */
  coordinatorCwd: string;
  roster: RosterStore;
  board: BoardStore;
  workspace: WorkspaceManager;
  /** The streaming runtime `createAgentSession` uses; opened from `agentDir` when omitted. */
  modelRuntime?: ModelRuntime;
  agentDir?: string;
  /** Where a worker's session file lives; defaults to `<swarmDir>/sessions`. */
  sessionDir?: string;
  /**
   * How worker sessions load extensions: `"load"` the host's own, `"none"`, or exactly the files an
   * array of paths names. See `WorkerExtensions` for what each form loads.
   */
  workerExtensions?: WorkerExtensions;
  thinkingLevel?: ThinkingLevel;
  /** The live workers one swarm may hold at once, including a revival; defaults to 8. */
  maxLiveWorkers?: number;
  /**
   * How long a worker may stay `waiting` before its session is disposed and the member is moved to
   * `stopped`, freeing its live-worker slot while its conversation stays on disk for the mention
   * that revives it. In milliseconds; `0` or absent never suspends a worker, which is the default.
   */
  idleTimeoutMs?: number;
  customTools?: WorkerToolFactory;
  createSession?: SessionFactory;
  /**
   * Builds one base loader; the default is the real `DefaultResourceLoader`. A test replaces it to
   * count what one swarm's discovery costs.
   */
  createBaseLoader?: BaseResourceLoaderFactory;
}

/**
 * The read-only session members the `/swarm` panel keys and draws one live transcript by. It is
 * deliberately not the `AgentSession`: the panel may read a conversation, never prompt, dispose, or
 * append to it.
 */
export interface LiveTranscript {
  getSessionId(): string;
  getEntryCount(): number;
  getEntries(): SessionEntry[];
}

export interface SpawnWorkerInput {
  caller: string;
  name: string;
  brief: string;
  model: string;
  workspace: WorkspaceMode;
  channels: readonly string[];
  /** The session file a forked worker continues; absent for a worker that starts its own session. */
  forkFrom?: string;
  /**
   * The batch the spawn belongs to; absent for a spawn that is not part of one. A batch's spawns
   * share exactly one write — the board's brief append order — and the turn covers it; everything
   * else a spawn writes is keyed to its own member.
   */
  briefOrder?: SpawnBriefOrder;
}

/**
 * A spawn's place in its batch's brief order. A batch creates its workers' sessions concurrently, so
 * without this a member could be briefed ahead of a name the caller asked for earlier, and the seqs
 * `swarm(add)` reports back would follow completion order. `turn` resolves when this spawn may
 * append its brief; `release` hands the following name its turn and runs on every path — a spawn
 * that fails before its brief releases too, so one name's failure cannot strand the rest of the
 * batch.
 */
export interface SpawnBriefOrder {
  turn: Promise<void>;
  release: () => void;
}

export interface SpawnedWorker {
  name: string;
  state: "working";
  model: string;
  channels: string[];
  sessionFile: string | null;
  workspaceRecord: WorkspaceRecord;
  /**
   * The board seq of the brief this spawn posted, so a caller can cite the brief's `#seq` without
   * reading the board back.
   */
  briefSeq: number;
  /**
   * The warnings the brief's own `post_message` receipt carried, verbatim and in the receipt's
   * order: the board's unresolved mentions first, then whatever its post observer appended. A post
   * is already durable when its warnings exist, so the receipt is the only route that reports them;
   * naming them `briefWarnings` keeps them apart from a warning about the spawn itself.
   */
  briefWarnings: string[];
}

export interface KilledWorker {
  name: string;
  workspace: { status: "noop" | "cleaned" | "cleanup_pending" };
}

interface LiveWorker {
  session: AgentSession;
  unsubscribe: () => void;
  /** Posts that matched the worker while its turn could not take them. */
  pending: BoardPost[];
  /** The failed-turn message `agent_end` recorded, read once by `agent_settled`. */
  failure: string | null;
  /** Whether a wake is being handed to the session, before it reports itself streaming. */
  dispatching: boolean;
  failing: boolean;
  disposed: boolean;
  /**
   * How many turns this session has been handed. A suspension captures it before writing its own
   * transition, so a value that moved means a turn started in the window — including one that also
   * settled there, which by then no busy predicate can still see.
   */
  turns: number;
  /** The pending idle-suspension deadline, or `undefined` when none is armed. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * One reopen of a `stopped` member. The receipt of every post handed to the reopen waits on it, so
 * a failure is reported on each post the reopen was given, not only the one that started it.
 */
interface Revival {
  /** The seq of the post whose mention started this reopen. */
  trigger: number;
  /**
   * Every seq this reopen was handed, including a mention that arrived while it ran: that post was
   * not delivered either, so a failed reopen must report it instead of leaving its receipt clean.
   */
  witnesses: Set<number>;
  /** Resolves with the warning of a failed revival, or `null` once the member is live again. */
  outcome: Promise<string | null>;
  /** Settled, so a later mention starts a fresh reopen instead of sharing this one. */
  done: boolean;
}

interface StartedSignal {
  promise: Promise<void>;
  resolve: () => void;
}

const MAIN_CHANNEL = "main";
const COORDINATOR = "coordinator";

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const started = (): StartedSignal => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** The text a wake dispatches, so the worker knows which post woke it without reading the board. */
const wakeText = (post: BoardPost): string =>
  `#${post.seq} ${post.member} in ${post.channel}: ${post.text}`;

/**
 * Whether a live member is in the middle of work, so a suspension must leave it alone: a turn it is
 * dispatching or streaming, a failed turn it is recovering, or a board wake it still has to take.
 */
const isBusy = (live: LiveWorker): boolean =>
  live.dispatching || live.failing || live.session.isStreaming || live.pending.length > 0;

/**
 * The live sessions behind roster members: it spawns a worker through the real Pi SDK, dispatches
 * its brief and wakeups, parks it when a turn settles, recovers a failed turn, and tears it down.
 * Authorization and name rules belong to `SwarmOrchestrator`, which is the only caller.
 */
export class WorkerRuntime {
  private readonly options: WorkerRuntimeOptions;
  private readonly roster: RosterStore;
  private readonly board: BoardStore;
  private readonly workspace: WorkspaceManager;
  /** The settings every worker session this runtime opens shares. */
  private readonly sessions: WorkerSessionConfig;
  /**
   * The static discovery result every worker sharing a `(cwd, agentDir)` reuses, one scan per key.
   * It belongs to this runtime, which is one `SwarmSession`'s: Pi's `/reload` emits
   * `session_shutdown` and then `session_start` (`src/extension/index.ts`), and `session_start`
   * opens a new `SwarmSession` with a new `WorkerRuntime`, so a reload starts from an empty cache
   * rather than serving the discovery it was meant to redo. `dispose()` and `shutdown()` clear it
   * for the teardown that no reopen follows.
   */
  private readonly resources: ResourceLoaderCache;
  #live = new Map<string, LiveWorker>();
  /**
   * The last revival of each member. An unsettled one is shared by every mention that arrives while
   * it runs, so two mentions that arrive together open one session; a settled one is kept only for
   * the receipt of the post that triggered it to collect its warning, and the next mention of that
   * member replaces it.
   */
  #revivals = new Map<string, Revival>();
  /** Reopens that passed the cap check but have not yet written their `working` row. */
  #reserved = new Set<string>();
  /** Set by `shutdown`; no wake, revive, or spawn may start a session after teardown began. */
  #closed = false;
  /**
   * The session event handlers still running. A handler's own writes outlive the event that started
   * them — a settle's `waiting` row lands after the session reported itself idle — so teardown waits
   * for them instead of letting a write race the close of the swarm directory.
   */
  #handlers = new Set<Promise<void>>();

  private constructor(options: WorkerRuntimeOptions, modelRuntime: ModelRuntime, agentDir: string) {
    this.options = options;
    this.roster = options.roster;
    this.board = options.board;
    this.workspace = options.workspace;
    this.resources = new ResourceLoaderCache();
    this.sessions = {
      agentDir,
      modelRuntime,
      sessionDir: options.sessionDir ?? path.join(options.swarmDir, "sessions"),
      thinkingLevel: options.thinkingLevel,
      workerExtensions: options.workerExtensions,
      customTools: options.customTools,
      createSession: options.createSession,
      createBaseLoader: options.createBaseLoader,
      resourceCache: this.resources,
    };
  }

  static async open(options: WorkerRuntimeOptions): Promise<WorkerRuntime> {
    const agentDir = options.agentDir ?? getAgentDir();
    const modelRuntime =
      options.modelRuntime ??
      (await ModelRuntime.create({
        authPath: path.join(agentDir, "auth.json"),
        modelsPath: path.join(agentDir, "models.json"),
      }));
    return new WorkerRuntime(options, modelRuntime, agentDir);
  }

  isLive(name: string): boolean {
    return this.#liveSession(name) !== undefined;
  }

  /**
   * A live member's conversation as it already sits in memory, or `undefined` once it is no longer
   * live; the panel reads a live transcript from here instead of opening the session file.
   */
  liveTranscript(name: string): LiveTranscript | undefined {
    const live = this.#liveSession(name);
    return live === undefined ? undefined : live.session.sessionManager;
  }

  /**
   * The live session behind one member, or `undefined` once it is gone. `isLive`, `sessionFile`, and
   * `liveTranscript` all read the live map through here, so no two callers can disagree about
   * whether a member is live.
   */
  #liveSession(name: string): LiveWorker | undefined {
    const live = this.#live.get(name);
    return live === undefined || live.disposed ? undefined : live;
  }

  /**
   * Deliver a synthetic prompt to a monitor that is parked and idle. Returns `false` when the
   * member cannot take one now: a worker or a monitor in any state but `waiting` is never prompted,
   * and a monitor whose turn is streaming, dispatching, or holding queued board wakes is left alone
   * so a tick never races or merges into a real wake. Two ticks that overlap for the same reason
   * cannot prompt one monitor twice.
   */
  async tickMonitor(name: string, text: string): Promise<boolean> {
    if (this.#closed) return false;
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return false;
    if (live.dispatching || live.failing || live.session.isStreaming || live.pending.length > 0) {
      return false;
    }
    const member = this.roster.get(name);
    if (member === undefined || member.role !== "monitor" || member.state !== "waiting") {
      return false;
    }
    await this.#dispatch(name, text);
    return true;
  }

  /**
   * The session file a member's conversation lives in: the live session's own file, else the file
   * the roster persisted for a member that was stopped. `undefined` when no file exists, as under
   * `--no-session` or before a session's first message.
   */
  sessionFile(name: string): string | undefined {
    const live = this.#liveSession(name);
    if (live !== undefined) return live.session.sessionFile;
    return this.roster.get(name)?.sessionFile ?? undefined;
  }

  async post(
    caller: string,
    text: string,
    channel?: string,
  ): Promise<{ seq: number; mentions: string[]; warnings: string[] }> {
    const receipt = await this.board.postMessage({
      member: caller,
      text,
      ...(channel === undefined ? {} : { channel }),
    });
    // A revival a mention starts runs after its post is durable, so the board's synchronous wake
    // cannot carry the outcome, and the reopen is awaited here instead: this receipt is the one
    // caller that waits for the reopen its own seq triggered, and no other post's receipt waits
    // with it.
    const warnings = await this.#revivalWarnings(receipt.seq);
    receipt.warnings.push(...warnings);
    return receipt;
  }

  read(caller: string, input: Omit<ReadBoardInput, "member">): ReadBoardResult {
    return this.board.readBoard({ ...input, member: caller });
  }

  async wait(caller: string, since: number, mentionsOnly?: boolean): Promise<WaitResult> {
    // The board is the park's only owner: it records the subscription here and a status row reports
    // it from that subscription, so a park costs no `roster.json` write.
    return this.board.wait({
      member: caller,
      since,
      ...(mentionsOnly === undefined ? {} : { mentionsOnly }),
    });
  }

  /**
   * Spawn a worker. Every step up to the brief is rollback-safe: a workspace or session failure
   * removes the tentative roster row and the workspace this call created, so a failed spawn is
   * indistinguishable from one that never happened, and the board brief is appended only once the
   * session exists and is durable before the brief is dispatched. A kill that lands before the row
   * reads `working` ends the spawn instead: the row is the kill's, and the spawn undoes the session
   * and workspace that kill could not reach, so no member is resurrected and nothing is leaked.
   *
   * A batch spawns several workers at once, and those spawns share the board's append order, so the
   * brief turn is released here whatever happens: `#startSpawn` releases it once its brief is
   * durable, and this wrapper releases it when the spawn fails first, so a failed name never holds
   * the names after it open.
   */
  async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
    let released = false;
    const releaseTurn = (): void => {
      if (released) return;
      released = true;
      input.briefOrder?.release();
    };
    try {
      return await this.#startSpawn(input, releaseTurn);
    } finally {
      releaseTurn();
    }
  }

  /** One spawn's body; `releaseTurn` hands the batch's next name its brief turn. See `spawn`. */
  async #startSpawn(input: SpawnWorkerInput, releaseTurn: () => void): Promise<SpawnedWorker> {
    if (this.#closed) throw new SwarmError("the swarm is shutting down and cannot spawn a worker");
    const model = this.#resolveModel(input.model);
    // The row `add` returns is the spawn's own role: the roster derives it from the name, and the
    // worker's role block states what the row holds rather than an argument the caller passed.
    const added = await this.roster.add({
      name: input.name,
      spawner: input.caller,
      model: input.model,
      channels: input.channels,
    });

    let workspaceRecord: WorkspaceRecord;
    try {
      workspaceRecord = await this.workspace.prepare(
        input.name,
        input.workspace,
        this.options.coordinatorCwd,
      );
    } catch (error) {
      await this.roster.remove(input.name).catch(() => undefined);
      throw error;
    }

    let session: AgentSession;
    try {
      session = await startWorkerSession(this.sessions, {
        cwd: workspaceRecord.path,
        model,
        worker: {
          name: input.name,
          role: added.role,
          channels: input.channels,
          spawner: input.caller,
          workspace: { mode: workspaceRecord.mode, path: workspaceRecord.path },
        },
        forkFrom: input.forkFrom,
      });
    } catch (error) {
      await this.workspace.cleanup(input.name, workspaceRecord);
      await this.roster.remove(input.name).catch(() => undefined);
      throw new SwarmError(
        `worker "${input.name}" could not start a session: ${detail(error)}`,
        error,
      );
    }

    const live: LiveWorker = {
      session,
      unsubscribe: () => undefined,
      pending: [],
      failure: null,
      dispatching: false,
      failing: false,
      disposed: false,
      turns: 0,
      timer: undefined,
    };
    live.unsubscribe = this.#observe(input.name, session);
    this.#live.set(input.name, live);

    // A batch creates its sessions concurrently, so the brief waits for its turn: waiting here is
    // what keeps the board's cross-name seq order — and the seqs `swarm(add)` reports back — the
    // input order the sequential spawn produced, without serializing the whole spawn.
    await input.briefOrder?.turn;

    // The spawn owns its session and workspace only until the row reads `working`. A kill can enter
    // that window: it marks this live entry before it awaits anything, disposes the session, drops
    // the entry, and writes `killed` — but the row carried no workspace record yet, so it cannot
    // remove the workspace this call prepared. Both are undone here, by the call that created them.
    const abandon = async (): Promise<never> => {
      // `live.disposed` is the one flag a kill and this undo share, so the session is disposed
      // exactly once: a session the kill took is left alone, and a session this undo takes is gone
      // from `#live` before the kill looks for it.
      if (!live.disposed) {
        live.disposed = true;
        live.unsubscribe();
        if (this.#live.get(input.name) === live) this.#live.delete(input.name);
        await session.abort().catch(() => undefined);
        session.dispose();
      }
      const cleanup = await this.workspace.cleanup(input.name, workspaceRecord);
      const pending = cleanup.status === "cleanup_pending" ? `; ${cleanup.warning}` : "";
      throw new SwarmError(`worker "${input.name}" was killed while starting${pending}`);
    };

    // The row is the authority on whether this member is still alive, and the live entry adds the
    // one signal the row cannot show yet: a kill queues its `killed` write behind the writes this
    // spawn is still making, so a row that still reads `spawning` beside a taken entry is already a
    // killed member. A row that has moved on to `waiting` is not a kill — a mention can wake a
    // spawning member's session before its brief — so only `killed` and a taken entry undo.
    const stillLive = (): boolean => {
      if (live.disposed) return false;
      const current = this.roster.get(input.name);
      return current !== undefined && current.state !== "killed";
    };

    // A member a kill already took is given no brief at all.
    if (!stillLive()) await abandon();

    // The brief is posted while the row still reads `spawning`, which is the state the post
    // observer skips: the spawn's own dispatch below is the brief's one delivery, and a row that
    // already read `working` would let the observer hand the same brief over a second time. The
    // row then becomes `working` in one write that also records the session file and the workspace,
    // and `#dispatch` below finds it already `working` and writes nothing: two durable states, one
    // write each, is the whole cost of a spawn's own roster.
    const channel = input.channels[0] ?? MAIN_CHANNEL;
    const receipt = await this.board.postMessage({
      member: input.caller,
      text: `@${input.name} ${input.brief}`.trimEnd(),
      channel,
      // The spawn's own `#dispatch` below is the brief's delivery, so the post observer must record
      // that hand-over instead of reporting the mention as one no route took.
      deliversTo: input.name,
    });

    // The turn covers this spawn's brief append, so the names after it cannot append a brief between
    // this one and the seq this spawn reports, and the board's seq order is the batch's input order.
    releaseTurn();

    // The brief is durable, so this is the last point the window can be abandoned from: a spawn
    // that published `working` over a `killed` row would resurrect a member whose session and
    // workspace are already gone.
    if (!stillLive()) await abandon();

    await this.roster.update(input.name, {
      state: "working",
      sessionFile: session.sessionFile ?? null,
      workspaceRecord,
    });

    // Publishing above is not the last word on the row: a kill that began just before it queues its
    // `killed` write behind that `working` write, so the row is re-read instead of trusted, and a
    // spawn whose member is no longer live never reports one.
    if (!stillLive()) await abandon();

    await this.#dispatch(input.name, input.brief);

    return {
      name: input.name,
      state: "working",
      model: input.model,
      channels: [...input.channels],
      sessionFile: session.sessionFile ?? null,
      workspaceRecord,
      briefSeq: receipt.seq,
      briefWarnings: [...receipt.warnings],
    };
  }

  /**
   * Tear one member down. Board and workspace effects are all keyed to this member, so a killed
   * worker's helpers keep their rows, sessions, and workspaces and stay manageable.
   */
  async kill(name: string): Promise<KilledWorker> {
    const member = this.roster.get(name);
    if (member === undefined) throw new SwarmError(`unknown member "${name}"`);
    if (member.role === "coordinator") {
      throw new SwarmError("the coordinator record cannot be killed");
    }
    if (member.state === "killed") throw new SwarmError(`member "${name}" is already killed`);

    this.board.unregisterWait(name);
    const live = this.#live.get(name);
    if (live !== undefined) {
      // The deadline a settled turn armed is cancelled before the session goes, so no suspension
      // can fire against a member that is already torn down.
      this.#clearIdleTimeout(live);
      live.disposed = true;
      live.unsubscribe();
      this.#live.delete(name);
      await live.session.abort().catch(() => undefined);
      live.session.dispose();
    }

    let workspace: CleanupResult = { status: "noop" };
    if (member.workspaceRecord !== null) {
      workspace = await this.workspace.cleanup(name, member.workspaceRecord);
    }

    const patch: RosterPatch = { state: "killed" };
    if (workspace.status === "cleanup_pending" && member.workspaceRecord !== null) {
      patch.workspaceRecord = { ...member.workspaceRecord, cleanupPending: true };
    }
    await this.roster.update(name, patch);

    return { name, workspace: { status: workspace.status } };
  }

  /**
   * Retry the workspace removal a `kill` left outstanding, once, at the swarm's open. It sits beside
   * `kill` because that is where `cleanupPending: true` is written: the flag keeps one owner, and
   * the write that clears it needs no second reader of the roster or of the workspace manager.
   *
   * Three invariants hold here. Only a `killed` row whose record reads `cleanupPending: true` is
   * retried: `kill` writes the flag together with `killed`, and only a killed member's managed
   * workspace is certain to be nobody's `cwd` — a `stopped` member revives into its own — while a
   * killed row without the flag may have been cleaned already, and a blind removal of it would pay a
   * doomed Git call per open. `cleanupPending: true` means exactly that a removal is outstanding, so
   * it is cleared only after `cleanup` reports `cleaned`, in one write that leaves the record's other
   * fields and the row as they were. A retry that cannot remove the workspace writes nothing, so the
   * row survives unchanged for the next open, and `cleanup`'s own `cleanup_pending` result is the
   * whole of the failure handling: it never throws, and an open must never fail over a workspace.
   */
  async retryPendingCleanup(): Promise<void> {
    // `members()` hands out copies, so a write below cannot change a row this loop has not reached.
    for (const member of this.roster.members()) {
      if (member.state !== "killed") continue;
      const record = member.workspaceRecord;
      if (record === null || !record.cleanupPending) continue;
      const cleaned = await this.workspace.cleanup(member.name, record);
      // `noop` and `cleanup_pending` both write nothing: only a workspace this retry removed is
      // reported as no longer pending.
      if (cleaned.status !== "cleaned") continue;
      await this.roster.update(member.name, {
        workspaceRecord: { ...record, cleanupPending: false },
      });
    }
  }

  /**
   * Switch one member's session to `ref`. A waiting member is woken with the notice, so it resumes
   * its unfinished work with its history intact; a member in any other state, such as the worker
   * calling this mid-turn, keeps its state and gets no prompt.
   */
  async switchModel(
    caller: string,
    name: string,
    ref: string,
  ): Promise<{ model: string; state: RosterState }> {
    const model = this.#resolveModel(ref);
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) {
      throw new SwarmError(`member "${name}" has no live session to switch`);
    }
    const member = this.roster.get(name);
    if (member === undefined) throw new SwarmError(`unknown member "${name}"`);
    // The session's own switch is the one that can refuse the model (missing credentials), so it
    // runs before the roster records a model the member is not actually running.
    await live.session.setModel(model);
    // A resumed worker is no longer parked: the notice below is what it was waiting for. The board
    // owns the park, so the drop is a board operation — dropping it keeps a status row from
    // reporting a park the member no longer holds, and the post observer is what reaches a live
    // member that holds none.
    if (member.state === "waiting") this.board.unregisterWait(name);
    const updated = await this.roster.update(name, { model: ref });
    if (member.state !== "waiting") return { model: ref, state: updated.state };
    await this.#dispatch(
      name,
      `"${caller}" switched your model to "${ref}". Continue your unfinished work.`,
    );
    return { model: ref, state: "working" };
  }

  /** The `BoardStore` wake handler: queue the posts and hand them to the session when it can take them. */
  async wake(member: string, posts: readonly BoardPost[]): Promise<void> {
    if (this.#closed) return;
    const live = this.#live.get(member);
    const reviving = live === undefined || live.disposed;
    // The board consumed this member's park to hand over these posts, and the post observer skips a
    // `stopped` row, so a post written while the reopen below runs would reach nobody. Re-arming the
    // park at the last post handed, before the reopen's first await, keeps a park on the member for
    // that whole window: a post landing in it is dispatched to this handler and queued once the
    // session is back. The park is the one hand-over, exactly as it is on any other wake.
    const holdsPark = reviving && this.roster.get(member)?.state === "stopped";
    if (holdsPark) this.#armPark(member, posts);
    // The reopen is handed every post of this wake, so a failure is reported on each receipt that
    // is still open and no mention that shared the reopen is left looking delivered.
    if (reviving) await this.#revive(member, posts);
    const target = this.#live.get(member);
    if (target === undefined || target.disposed) {
      // The board drops a waiter before this handler runs, so a stopped member would never hear the
      // next mention if nothing re-armed it. The posts it could not take are dropped with it; the
      // notice the failed revival posts, and the warning on the receipt of every post the reopen
      // was handed, are what tell its spawner, and only a fresh mention retries.
      if (this.roster.get(member)?.state === "stopped") this.#armPark(member, posts);
      return;
    }
    // A hand-over consumes whatever park the member held, on every route: the board's own dispatch
    // drops its subscription before calling this handler, the extension's post observer reaches a
    // member no park caught, and a caller may hand posts over directly. A live member is the post
    // observer's to reach from here on, so nothing may report it as still parked — neither table.
    this.board.unregisterWait(member);
    target.pending.push(...posts);
    // A post handed over is taken, not only one the member read itself: recording the hand-over as
    // this member's read moves the board's position as the post is queued, so a status row reports
    // the delivery before the turn that takes it even starts, and a queued post of a member killed
    // mid-turn stays recorded. One writer of the read position, so the board's non-rewinding rule
    // keeps living in one place. The park the board consumed to make this hand-over is gone with it,
    // so no roster write records that either.
    this.read(member, { seqs: posts.map((post) => post.seq) });
    void this.#flushWakes(member);
  }

  /**
   * Reopen a `stopped` member's persisted session so the posts waiting for it have a session again.
   * A member that cannot be reopened stays stopped and the member responsible for it is told, so a
   * mention never disappears silently; its board subscription is re-armed so a later mention retries
   * the revival instead of finding nobody subscribed. Concurrent mentions share the one reopen.
   * Returns the warning of a failed reopen to every mention the reopen was handed, including one
   * that arrived while it ran: a post that reopen could not deliver is reported, never silent.
   */
  async #revive(name: string, posts: readonly BoardPost[]): Promise<string | null> {
    if (this.#closed) return null;
    const handed = posts.map((post) => post.seq);
    const last = this.#revivals.get(name);
    if (last !== undefined && !last.done) {
      for (const seq of handed) last.witnesses.add(seq);
      await last.outcome;
      return null;
    }
    const member = this.roster.get(name);
    if (member === undefined || member.state !== "stopped") return null;

    const revival: Revival = {
      trigger: posts.at(-1)?.seq ?? 0,
      witnesses: new Set(handed),
      outcome: this.#reopen(name, member),
      done: false,
    };
    this.#revivals.set(name, revival);
    try {
      return await revival.outcome;
    } finally {
      revival.done = true;
    }
  }

  /**
   * The warnings of the revivals `seq` was handed to, each awaited at most for its own reopen. A
   * revival outlives the post that started it, so its outcome is collected here instead of being
   * returned through the board's synchronous wake; a mention that landed while it ran is a witness,
   * so a failed reopen reports on that post too.
   */
  async #revivalWarnings(seq: number): Promise<string[]> {
    const triggered = [...this.#revivals.values()].filter(
      (revival) => revival.trigger === seq || revival.witnesses.has(seq),
    );
    const warnings: string[] = [];
    for (const revival of triggered) {
      const warning = await revival.outcome;
      if (warning !== null) warnings.push(warning);
    }
    return warnings;
  }

  /**
   * Reopen one member's session; returns the receipt warning of a failure, or `null` on success. It
   * never rejects: the mention that triggered it holds a committed seq, so a receipt awaiting the
   * reopen must not turn this failure into a failed post.
   */
  async #reopen(name: string, member: RosterMember): Promise<string | null> {
    try {
      if (member.sessionFile === null) {
        throw new SwarmError(`member "${name}" has no session file to reopen`);
      }
      if (member.model === null) throw new SwarmError(`member "${name}" has no model to reopen`);
      const model = this.#resolveModel(member.model);
      // A revival opens the same in-process session a spawn does, so it obeys the same cap. A
      // reopen that has not yet written its `working` row reserves its slot, so two mentions
      // arriving at one free slot cannot both open a session.
      const limit = this.options.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
      const liveNow = liveWorkerCount(this.roster.members()) + this.#reserved.size;
      if (liveNow >= limit) {
        const reason = `${liveNow} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`;
        return this.#announceFailedRevival(
          name,
          `worker "${name}" was not revived: ${reason}`,
          `@${name} was not revived and is still stopped: ${reason}`,
        );
      }
      const cwd = member.workspaceRecord?.path ?? this.options.coordinatorCwd;
      // The reservation outlives session creation: the roster row is what every other capacity
      // check reads, so the slot stays taken until that row says `working`.
      this.#reserved.add(name);
      try {
        const session = await reopenWorkerSession(this.sessions, {
          cwd,
          model,
          worker: {
            name,
            role: member.role,
            channels: member.channels,
            spawner: member.spawner,
            workspace: { mode: member.workspaceRecord?.mode ?? "inherit", path: cwd },
          },
          sessionFile: member.sessionFile,
        });
        const live: LiveWorker = {
          session,
          unsubscribe: () => undefined,
          pending: [],
          failure: null,
          dispatching: false,
          failing: false,
          disposed: false,
          turns: 0,
          timer: undefined,
        };
        this.#live.set(name, live);
        try {
          live.unsubscribe = this.#observe(name, session);
          // The roster is the authority on who is live, so a reopen that cannot record `working`
          // leaves no session behind for the next revival to collide with.
          await this.roster.update(name, {
            state: "working",
            sessionFile: session.sessionFile ?? member.sessionFile,
          });
        } catch (error) {
          live.disposed = true;
          live.unsubscribe();
          this.#live.delete(name);
          session.dispose();
          throw error;
        }
      } finally {
        this.#reserved.delete(name);
      }
      return null;
    } catch (error) {
      const reason = `could not be revived and is still stopped: ${detail(error)}`;
      return this.#announceFailedRevival(name, `worker "${name}" ${reason}`, `@${name} ${reason}`);
    }
  }

  /**
   * Announce a failed revival on the board and return the warning its receipt carries. The notice is
   * best effort: it appends a second board post after the mention that triggered the revival is
   * already durable, so a notice that cannot be written is reported in the warning instead of
   * failing the receipt for that mention.
   */
  async #announceFailedRevival(name: string, notice: string, warning: string): Promise<string> {
    try {
      await this.#report(name, notice);
      return warning;
    } catch (error) {
      return `${warning}; the board notice could not be posted: ${detail(error)}`;
    }
  }

  async dispose(): Promise<void> {
    for (const [name, live] of [...this.#live]) {
      this.#clearIdleTimeout(live);
      live.disposed = true;
      live.unsubscribe();
      this.#live.delete(name);
      await live.session.abort().catch(() => undefined);
      live.session.dispose();
    }
    // Every subscription is gone, so no handler can start; the ones still running wrote their rows
    // after the sessions reported idle, and a caller that closes the swarm directory waits for them.
    await this.#settleHandlers();
    // The scan is a cache of the disk, not state a member owns, so it goes with the sessions that
    // read it: a spawn after this dispose discovers the disk again.
    this.resources.clear();
  }

  /**
   * Subscribe the runtime to one session's events. The handler runs detached from the SDK's emit, so
   * it is tracked here (teardown awaits it) and its failure is reported to the swarm: a rejected
   * promise nothing holds would end the host process, and the row it could not write is state a
   * member's spawner can act on.
   */
  #observe(name: string, session: AgentSession): () => void {
    return session.subscribe((event) => {
      const handler = this.#onEvent(name, event).then(
        () => undefined,
        (error: unknown) => this.#reportHandlerFailure(name, error),
      );
      this.#handlers.add(handler);
      void handler.then(() => this.#handlers.delete(handler));
    });
  }

  /** Report a session event handler that could not finish, without failing on the report too. */
  async #reportHandlerFailure(name: string, error: unknown): Promise<void> {
    await this.#report(
      name,
      `worker "${name}" left a session event's writes unwritten: ${detail(error)}`,
    ).catch(() => undefined);
  }

  /** Wait for every session event handler still running, including any it starts while waiting. */
  async #settleHandlers(): Promise<void> {
    while (this.#handlers.size > 0) await Promise.allSettled([...this.#handlers]);
  }

  /**
   * Tear the whole pool down for a Pi session that is ending: abort every live session, wait for
   * them together against one deadline, then dispose them whether or not they settled, and persist
   * every surviving member as `stopped` so the next `session_start` restores them. A `stopped` row is
   * the one row that carries a park point, and it records where the member's board park sits right
   * now (or none), so the restore re-parks that member exactly where it was and never re-delivers a
   * mention its park already consumed. A session that hangs its abort is force-disposed at the
   * deadline; Pi exit must never wait on it.
   */
  async shutdown(timeoutMs: number): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const live = [...this.#live.values()];
    this.#live.clear();
    const aborts: Promise<void>[] = [];
    for (const worker of live) {
      this.#clearIdleTimeout(worker);
      worker.disposed = true;
      worker.unsubscribe();
      aborts.push(
        worker.session.abort().then(
          () => undefined,
          () => undefined,
        ),
      );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([Promise.all(aborts), deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    for (const worker of live) worker.session.dispose();
    // A settle that landed just before the abort writes its member's last row here; waiting for it
    // first is what keeps that `waiting` row from overwriting the `stopped` mark written below.
    await this.#settleHandlers();
    for (const member of this.roster.members()) {
      if (member.role === "coordinator" || member.state === "killed") continue;
      // The session is ending and the board is about to close, so a failed write has nowhere to be
      // reported; losing one `stopped` marker only means the next start re-marks the row. The park
      // point is read before this write and replaced either way, so a stale point a live row still
      // carried cannot survive the restart.
      const parkedOn = this.#parkedAt(member.name);
      await this.roster.update(member.name, { state: "stopped", parkedOn }).catch(() => undefined);
    }
    // Nothing can spawn or revive after `#closed`, so the cache has no reader left; dropping it
    // keeps a torn-down swarm from holding the discovery, and its scanner, alive.
    this.resources.clear();
  }

  #resolveModel(ref: string): WorkerModel {
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash === ref.length - 1) {
      throw new SwarmError(`model "${ref}" must be "provider/id"`);
    }
    const model = this.sessions.modelRuntime.getModel(ref.slice(0, slash), ref.slice(slash + 1));
    if (model === undefined) throw new SwarmError(`unknown model "${ref}"`);
    return model;
  }

  /**
   * Record that `name` is taking a turn. A spawn writes the member's `working` row, with its session
   * file and workspace record, right before it dispatches the brief, so repeating that row here
   * would be a second durable write of a state the file already holds. The write stays for every
   * dispatcher whose row reads otherwise — a hand-over from a parked member, a model-switch notice,
   * and a monitor tick — where the change to `working` is the transition both tables report. The row
   * is read and written with no await between them, so no other mutation can slip in between.
   *
   * `#dispatch` always awaits this call, even when it writes nothing: the SDK defers a prompt issued
   * while it is emitting `agent_settled` and issues it once more after that emit, so a turn started
   * by that listener must not be handed over before the emit returns.
   */
  async #markWorking(name: string): Promise<void> {
    if (this.roster.get(name)?.state === "working") return;
    await this.roster.update(name, { state: "working" });
  }

  /**
   * Dispatch one turn. The spawn resolves once the run is accepted (its `preflightResult`) rather
   * than when the whole turn finishes, so a slow model never holds the spawn open; a prompt that
   * never starts is a failed turn, not a failed spawn.
   */
  async #dispatch(name: string, text: string): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    // Every turn starts here — a brief, a wake, a revival, a model switch — so cancelling the idle
    // deadline here is what keeps a pending suspension from disposing a member that just took work,
    // and the counter is what the suspension reads if that turn also settles inside its window.
    this.#clearIdleTimeout(live);
    live.turns += 1;
    live.dispatching = true;
    await this.#markWorking(name);
    const signal = started();
    try {
      live.session
        .prompt(text, {
          expandPromptTemplates: false,
          preflightResult: () => signal.resolve(),
        })
        .catch((error: unknown) => {
          signal.resolve();
          void this.#failWorker(name, detail(error));
        });
      await signal.promise;
    } finally {
      live.dispatching = false;
    }
  }

  /**
   * Park `member` at the newest post handed to it and hand over anything newer it is unread on, so a
   * mention that landed while it had no session is not lost. Returns whether the park was armed: an
   * unread mention that is handed over leaves no park behind for the caller to clear.
   */
  #armPark(member: string, posts: readonly BoardPost[]): boolean {
    const since = posts.reduce((highest, post) => Math.max(highest, post.seq), 0);
    return this.#armParkAt(member, since);
  }

  /**
   * Arm a mentions park at `since` and hand over anything newer the member is unread on, so a post
   * that landed while it had no subscription is not lost. Returns whether the park was armed: an
   * unread post that is handed over leaves no park behind for the caller to clear. Both callers arm
   * the same park — a member that just settled, and one a suspension found holding none — so there
   * is no mode to pass: a park the member made for itself never reaches this helper, which is what
   * keeps its own point and mode.
   */
  #armParkAt(member: string, since: number): boolean {
    const armed = this.board.wait({ member, since, mentionsOnly: true });
    if (armed.status === "unread") {
      // A mention that landed while the revival was running is unread at `since`; hand it over so the
      // member hears it instead of the board leaving the member with no subscription.
      void this.wake(member, armed.posts);
      return false;
    }
    return true;
  }

  /**
   * The point a member's current park sits at, or `null` when the board holds none for it. The
   * board's own roster view is the one place a park's point lives, so a suspension reads it rather
   * than keeping a second copy that could disagree.
   */
  #parkedAt(name: string): number | null {
    const status = this.board.readBoard({ member: name, status: true });
    if (status.kind !== "roster") return null;
    const row = status.members.find((member) => member.name === name);
    return row?.parkedOn ?? null;
  }

  /** The seq of the last post a member may see, where a member that holds no park re-parks. */
  #visibleHead(name: string): number {
    // Reading here must not look like a read by the member: the newest visible post comes from
    // `recentPosts`, which moves no read position, the same expression a restore parks at.
    const recent = this.board.recentPosts(name, 1);
    return recent.at(-1)?.seq ?? 0;
  }

  async #flushWakes(name: string): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    // A recovery is aborting this session, so a turn started now would land in the session being
    // failed and end with it. The post stays queued and the recovery's own flush prompts it once
    // the abort has finished.
    if (live.failing) return;
    if (live.dispatching || live.session.isStreaming) return;
    if (live.pending.length === 0) return;
    const posts = live.pending.splice(0, live.pending.length);
    await this.#dispatch(name, posts.map(wakeText).join("\n"));
  }

  /**
   * Arm a settled worker's idle deadline. Nothing is armed for a host that configured no timeout or
   * `0`, so an unset setting keeps today's behavior exactly: a `waiting` worker stays live until the
   * swarm ends. The deadline is `unref`'d, the rule the watchdog's interval already follows, so a
   * pending suspension never keeps Pi's process alive.
   */
  #armIdleTimeout(name: string): void {
    const timeoutMs = this.options.idleTimeoutMs;
    if (timeoutMs === undefined || timeoutMs <= 0) return;
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    // A member that is not idle in this exact sense must never be armed for disposal: a turn it is
    // dispatching or streaming, a failed turn it is recovering, and a board wake it still has to
    // take would go with the session.
    if (isBusy(live)) return;
    this.#clearIdleTimeout(live);
    const timer = setTimeout(() => {
      // A suspension that fails must not become an unhandled rejection on a timer with no caller.
      void this.#suspendIdle(name).catch(() => undefined);
    }, timeoutMs);
    timer.unref();
    live.timer = timer;
  }

  /** Cancel a member's pending idle deadline, on every path that starts work or tears it down. */
  #clearIdleTimeout(live: LiveWorker): void {
    if (live.timer === undefined) return;
    clearTimeout(live.timer);
    live.timer = undefined;
  }

  /**
   * Suspend one idle `waiting` worker: write the `stopped` row that frees its live-worker slot, then
   * dispose the session whose conversation that row's session file keeps. The order is what makes a
   * mention that lands during the transition reach the session it was meant for: the park is armed
   * first, while the row still reads `waiting`, so a post written in the window is handed to the
   * live session instead of being dropped, and the re-verification below then finds the member busy
   * and suspends nothing. A member that cannot be reopened is never suspended, because that would
   * turn a live idle worker into one every later mention could only warn about.
   */
  async #suspendIdle(name: string): Promise<void> {
    if (this.#closed) return;
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    const member = this.roster.get(name);
    // Only a `waiting` worker is suspended. A monitor is driven by the watchdog's tick, which reaches
    // only a live session, so a suspended one would end stall monitoring with no signal; the
    // coordinator is the host's own session and never enters `#live` at all.
    if (member === undefined || member.role !== "worker" || member.state !== "waiting") return;
    if (isBusy(live)) return;
    // The live session's own file first, so the row names the conversation this session wrote.
    const sessionFile = live.session.sessionFile ?? member.sessionFile;
    if (sessionFile === undefined || sessionFile === null) return;

    const turns = live.turns;
    // A park first, and the point it leaves armed second: the board is the only route into a
    // `stopped` member, so arming after the write would leave a window in which a mention is neither
    // an observer target nor a park's. A park the member made for itself is left exactly as it is,
    // mode and point, so an explicit `mentions_only: false` wait keeps its reach.
    if (this.#parkedAt(name) === null) this.#armParkAt(name, this.#visibleHead(name));
    const parkedOn = this.#parkedAt(name) ?? this.#visibleHead(name);
    await this.roster.update(name, { state: "stopped", parkedOn, sessionFile });

    // The two write orders are indistinguishable from here, so the row alone cannot answer whether
    // the member took work. The re-verification reads the same busy set, plus the turn counter and
    // the row, and only a member that is still this suspension's idle one is disposed.
    const current = this.#live.get(name);
    if (this.#closed || current !== live) return;
    const row = this.roster.get(name);
    if (isBusy(live) || live.turns !== turns || row?.state !== "stopped") {
      // A turn started inside the window — or a wake it still holds, or a recovery it is in — so the
      // member is live and the row must not read `stopped` over it: the post observer skips that row
      // and the member would be unreachable until a reload. Repair the row to what the live member
      // is and record no park point: the board owns that, and a live row's point is a leftover of an
      // earlier suspension that nothing reads.
      const state: RosterState = isBusy(live) ? "working" : "waiting";
      if (this.#parkedAt(name) === null) this.#armParkAt(name, this.#visibleHead(name));
      await this.roster.update(name, { state });
      return;
    }

    live.disposed = true;
    live.unsubscribe();
    this.#clearIdleTimeout(live);
    this.#live.delete(name);
    // A mention that lands between this removal and the abort's resolution finds no live entry, so
    // it revives the member and opens a second session on the same file while this one is still
    // aborting. The aborting session is idle by then, so no wrong result follows: what the old
    // session may still append after the new one's snapshot is left for the next reopen to show, and
    // closing that window would need the disposal to hold the section against a revival.
    await live.session.abort().catch(() => undefined);
    // The removal above is the claim: every other owner — `kill`, `dispose`, `shutdown`, another
    // suspension — reaches a session only through `#live`, and this entry left that map in the same
    // synchronous block that marked it disposed, so no other owner can reach this session now and
    // this call is its only one. Re-reading `#closed` here would leak instead of protect: a teardown
    // that began during this abort already dropped the entry from its own snapshot, so a `#closed`
    // branch would skip the one dispose that can still run.
    live.session.dispose();
  }

  async #onEvent(name: string, event: AgentSessionEvent): Promise<void> {
    if (event.type === "agent_end") {
      // The turn's error arrives as the last assistant message, not as a rejected prompt, so the
      // marker is recorded here and acted on at the settle boundary that always follows it.
      const last = [...event.messages].reverse().find((message) => message.role === "assistant");
      if (last?.stopReason === "error" && !event.willRetry) {
        const live = this.#live.get(name);
        if (live !== undefined && !live.disposed) {
          live.failure = last.errorMessage ?? "the turn failed";
        }
      }
      return;
    }
    if (event.type !== "agent_settled") return;

    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    if (live.failure !== null) {
      const failure = live.failure;
      live.failure = null;
      await this.#failWorker(name, failure);
      return;
    }
    if (live.pending.length > 0) {
      await this.#flushWakes(name);
      return;
    }
    // `agent_settled` clears the session's run flag before it emits the event, and the emit awaits
    // extension handlers, so a wake can start a new turn before this listener runs. A late settle
    // must not overwrite that turn's `working` with `waiting`: the worker is busy again.
    if (live.dispatching || live.session.isStreaming) return;
    await this.roster.update(name, { state: "waiting" });
    // The row is the idle state this deadline is measured from; a member that took work again in
    // the meantime is refused by the arm's own re-check.
    this.#armIdleTimeout(name);
  }

  /** Return a failed worker to `waiting` and tell the member responsible for it. */
  async #failWorker(name: string, message: string): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed || live.failing) return;
    live.failing = true;
    try {
      await live.session.abort().catch(() => undefined);
      await live.session.waitForIdle().catch(() => undefined);
      if (live.disposed) return;
      await this.roster.update(name, { state: "waiting" });
      await this.#report(name, `worker "${name}" failed and is waiting: ${message}`);
    } finally {
      live.failing = false;
    }
    // Every recovery ends `waiting` with the posts it was handed already recorded as read, and the
    // flush belongs here rather than at a trigger: the two entry points differ — a failed settle,
    // and a prompt that never started, where no settle follows to flush at — while what owes the
    // prompt is the recovery itself. Running after the abort and after `failing` is cleared is what
    // makes it safe: a post handed over mid-abort was refused by `#flushWakes` and is still queued
    // here, so it is prompted once, after the failed turn, instead of into it. A disposed or
    // streaming session and an empty queue are refused, and `#flushWakes` splices `pending` before
    // it prompts, so a failure of the flushed turn hands the next recovery nothing and cannot loop.
    await this.#flushWakes(name);
    // A recovered member is idle again once its queued wakes are prompted, so this is where its idle
    // deadline is measured from; the arm refuses a member the flush left streaming or holding more.
    this.#armIdleTimeout(name);
  }

  /**
   * Post a problem with `name` for the member that can act on it. A killed spawner can no longer
   * act, so its own spawner (the coordinator at depth 1) is the surviving member that can switch
   * the model or otherwise recover.
   */
  async #report(name: string, text: string): Promise<void> {
    const member = this.roster.get(name);
    const spawner = member?.spawner ?? null;
    const target =
      spawner === null || this.roster.get(spawner)?.state === "killed" ? COORDINATOR : spawner;
    await this.board.postMessage({
      member: name,
      text: `@${target} ${text}`,
      channel: member?.channels[0] ?? MAIN_CHANNEL,
    });
  }
}
