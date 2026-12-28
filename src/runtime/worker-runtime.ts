import path from "node:path";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  getAgentDir,
  ModelRuntime,
  type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import {
  type BoardPost,
  type BoardStore,
  capWarnings,
  detail,
  formatWake,
  isDonePost,
} from "../board/board-store.ts";
import {
  type CleanupResult,
  exists,
  type WorkspaceManager,
  type WorkspaceMode,
  type WorkspaceRecord,
} from "../workspace/workspace-manager.ts";
import {
  type AcpAgentRegistry,
  type AcpSteerMode,
  acpAgentOfModelRef,
  DEFAULT_ACP_AGENTS,
  mergeAcpAgents,
  parseAcpModelRef,
} from "./acp-registry.ts";
import {
  type AcpSessionConfig,
  acpModelFor,
  reopenAcpSession,
  startAcpSession,
} from "./acp-session.ts";
import { clipText, isMonitorName } from "./names.ts";
import type { ParkedMode, RosterMember, RosterPatch, RosterState, RosterStore } from "./roster.ts";
import {
  type BaseResourceLoaderFactory,
  parseModelRef,
  type ReopenWorkerSessionInput,
  ResourceLoaderCache,
  reopenWorkerSession,
  type SessionFactory,
  type StartWorkerSessionInput,
  startWorkerSession,
  type WorkerContextFiles,
  type WorkerExtensions,
  type WorkerModel,
  type WorkerSession,
  type WorkerSessionConfig,
  type WorkerSkills,
  type WorkerThinkingLevel,
  type WorkerToolFactory,
} from "./worker-session.ts";

export type { SessionFactory, SessionRequest, WorkerToolFactory } from "./worker-session.ts";

export const DEFAULT_MAX_LIVE_WORKERS = 8;

const LIVE_WORKER_STATES: ReadonlySet<RosterState> = new Set(["spawning", "working", "waiting"]);

const MODEL_RUNTIME_CACHE_SYMBOL = Symbol.for("pi-swarm.modelRuntimeCache");

const defaultModelRuntime = (agentDir: string): Promise<ModelRuntime> => {
  const scope = globalThis as unknown as Record<
    symbol,
    Map<string, Promise<ModelRuntime>> | undefined
  >;
  let cache = scope[MODEL_RUNTIME_CACHE_SYMBOL];
  if (cache === undefined) {
    cache = new Map();
    scope[MODEL_RUNTIME_CACHE_SYMBOL] = cache;
  }
  const cached = cache.get(agentDir);
  if (cached !== undefined) return cached;
  const created = ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  }).catch((error: unknown) => {
    if (cache.get(agentDir) === created) cache.delete(agentDir);
    throw error;
  });
  cache.set(agentDir, created);
  return created;
};

export const liveWorkerCount = (members: Iterable<RosterMember>): number => {
  let live = 0;
  for (const member of members) {
    if (member.name !== "coordinator" && LIVE_WORKER_STATES.has(member.state)) live += 1;
  }
  return live;
};

export interface WorkerRuntimeOptions {
  swarmDir: string;
  coordinatorCwd: string;
  roster: RosterStore;
  board: BoardStore;
  workspace: WorkspaceManager;
  modelRuntime?: ModelRuntime;
  agentDir?: string;
  workerExtensions?: WorkerExtensions;
  workerSkills?: WorkerSkills;
  workerContextFiles?: WorkerContextFiles;
  workerThinkingLevel?: WorkerThinkingLevel;
  maxLiveWorkers?: number;
  recordUsage?: (record: UsageRecord) => void;
  customTools?: WorkerToolFactory;
  createSession?: SessionFactory;
  createBaseLoader?: BaseResourceLoaderFactory;
  acpAgents?: AcpAgentRegistry;
  /** Test/SDK fallback command for the built-in `agy` profile when `acpAgents` omits `agy`. */
  acpCommand?: readonly string[];
}

export interface SpawnBriefOrder {
  turn: Promise<void>;
  release: () => void;
}

export interface SpawnWorkerInput {
  caller: string;
  name: string;
  brief: string;
  model: string;
  workspace: WorkspaceMode;
  forkFrom?: string;
  briefOrder?: SpawnBriefOrder;
}

export interface SpawnedWorker {
  name: string;
  state: "working";
  model: string;
  sessionFile: string | null;
  workspaceRecord: WorkspaceRecord;
  briefSeq: number;
  briefWarnings: string[];
}

export interface KilledWorker {
  name: string;
  workspace: { status: "noop" | "cleaned" | "cleanup_pending" };
  /** Helpers, running or stopped, the killed member leaves behind. */
  orphans?: string[];
}

interface ResolvedModel {
  model: WorkerModel;
  thinkingLevel?: WorkerThinkingLevel;
  /** Whether the reference selected the external agy runtime instead of a Pi session. */
  acp: boolean;
  /** How a mid-turn mention steers a live ACP turn; a Pi worker ignores it. */
  acpSteer: AcpSteerMode;
  open(input: StartWorkerSessionInput): Promise<WorkerSession>;
  reopen(input: ReopenWorkerSessionInput): Promise<WorkerSession>;
}

/** The assistant message's text blocks joined in order. */
const assistantText = (message: { content: readonly { type: string }[] }): string => {
  let text = "";
  for (const block of message.content) {
    if (block.type === "text") text += (block as { text?: string }).text ?? "";
  }
  return text;
};

/** A failed turn's message with Pi's retry verdict already applied. */
interface TurnFailure {
  message: string;
  retryable: boolean;
}

/**
 * A failure with no assistant message behind it (a prompt that was rejected before its turn
 * started) carries no retry verdict to respect; it keeps the legacy recovery: wait, then flush.
 */
const promptFailure = (message: string): TurnFailure => ({ message, retryable: true });

interface LiveWorker {
  session: WorkerSession;
  unsubscribe: () => void;
  pending: BoardPost[];
  /** Spawn-window seqs below the brief: accepting the brief moves the cursor past them unread. */
  heldBelowCursor: Set<number>;
  omitted: number;
  /**
   * Wake batches already injected into the open turn but not yet committed: their posts left
   * `pending`, yet `readSeq`/`delivered` stay behind them until a clean settlement.
   */
  injected: { posts: BoardPost[]; omitted: number }[];
  /** Set when the server refused an injected prompt; later mentions wait for the next turn. */
  injectRefused: boolean;
  /**
   * Highest queued seq a board notice has announced, so a retry or continuation repeats none;
   * `Infinity` while a notice waits in Pi's queue, since it covers every post until delivered.
   */
  nudgedSeq: number;
  /** The current turns were started by an anything-mode park. */
  watching: boolean;
  failure: TurnFailure | null;
  dispatching: boolean;
  /** The roster's `unbriefedSeq`, known before the write that records it lands. */
  unbriefed: boolean;
  failing: boolean;
  disposed: boolean;
  /** The in-flight session close, so no cleanup or reopen races a still-running close. */
  closing?: Promise<void>;
  /** True while `switchModel` is mutating this live session, blocking concurrent hibernation. */
  switching: boolean;
  /** Whether the worker's last post since its latest prompt started with `[done]`. */
  done: boolean;
  /** Dispatch generation, so a post that settles after the next turn starts cannot update `done`. */
  turn: number;
  /** Whether this worker runs on the external agy runtime rather than a Pi session. */
  acp: boolean;
  /** How a mid-turn mention steers this ACP worker's active turn; a Pi worker ignores it. */
  acpSteer: AcpSteerMode;
  /**
   * Last assistant text of the current turn: `null` none yet, `undefined` a cancelled turn that
   * posts nothing, a string the reply to post when the turn settles cleanly.
   */
  reply: string | null | undefined;
  /** Epoch ms of the latest session event or dispatch for liveness reporting and LRU eviction. */
  lastActivityAt: number;
  /**
   * The spawn still has a kill check ahead of it, so a kill leaves the workspace removal to that
   * check; cleared, synchronously, once the last check has passed.
   */
  spawnChecks?: boolean;
}

interface Revival {
  trigger: number;
  witnesses: Set<number>;
  outcome: Promise<string | null>;
  done: boolean;
}

const COORDINATOR = "coordinator";
const NUDGE_TYPE = "swarm_nudge";

const isInside = (container: string, candidate: string): boolean => {
  const parent = path.resolve(container);
  const target = path.resolve(candidate);
  const relative = path.relative(parent, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

const started = () => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** Aborts a session, swallowing a synchronous throw or rejected promise. */
const abortQuietly = (session: WorkerSession): Promise<void> => {
  try {
    return Promise.resolve(session.abort()).then(
      () => undefined,
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
};

/** Disposes a session, swallowing a synchronous throw or rejected promise. */
const disposeQuietly = (session: WorkerSession, graceMs?: number): Promise<void> => {
  try {
    return Promise.resolve(session.dispose(graceMs)).then(
      () => undefined,
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
};

export type TranscriptMessage = AgentSession["messages"][number];
export type SessionListener = Parameters<AgentSession["subscribe"]>[0];
export type Unsubscribe = ReturnType<AgentSession["subscribe"]>;

/** A read-only copy of a live worker's conversation: the entries are the session's own objects. */
export interface LiveTranscript {
  sessionId: string;
  messages: TranscriptMessage[];
  streaming: TranscriptMessage | undefined;
  pendingToolCalls: ReadonlySet<string>;
}

/**
 * In-process Pi SDK worker runtime: manages spawning, turn dispatch, auto-parking, revival,
 * error recovery, model switching, killing, and shutdown. Ephemeral turn state stays in memory.
 */
export class WorkerRuntime {
  readonly #options: WorkerRuntimeOptions;
  readonly #roster: RosterStore;
  readonly #board: BoardStore;
  readonly #workspace: WorkspaceManager;
  readonly #agentDir: string;
  readonly #acpAgents: AcpAgentRegistry;
  readonly #sessions: Omit<WorkerSessionConfig, "modelRuntime">;
  readonly #resources: ResourceLoaderCache;
  readonly #live = new Map<string, LiveWorker>();
  readonly #revivals = new Map<string, Revival>();
  readonly #hibernating = new Map<string, Promise<boolean>>();
  /** In-flight session closes per name, surviving removal from `#live` until dispose settles. */
  readonly #closing = new Map<string, Promise<void>>();
  /** In-flight kills per name, so a second kill cannot bypass the first kill's awaits. */
  readonly #kills = new Map<string, Promise<unknown>>();
  readonly #reserved = new Set<string>();
  /** Names whose spawn is still creating its workspace and session, which that spawn cleans up. */
  readonly #starting = new Set<string>();
  /** In-flight spawns per caller: a killed caller's name is not reused until they settle. */
  readonly #spawning = new Map<string, number>();
  readonly #handlers = new Set<Promise<void>>();
  #closed = false;

  private constructor(options: WorkerRuntimeOptions, agentDir: string) {
    this.#options = options;
    this.#roster = options.roster;
    this.#board = options.board;
    this.#workspace = options.workspace;
    this.#resources = new ResourceLoaderCache();
    this.#agentDir = agentDir;
    // Retain acpCommand as a thin agy fallback for existing test/SDK harnesses; when acpAgents
    // explicitly defines agy, that whole profile wins and the fallback command is ignored.
    const provided = options.acpAgents;
    let acpAgents = mergeAcpAgents(provided);
    if (
      options.acpCommand !== undefined &&
      !(provided !== undefined && Object.hasOwn(provided, "agy"))
    ) {
      acpAgents = {
        ...acpAgents,
        agy: { ...DEFAULT_ACP_AGENTS.agy, command: options.acpCommand },
      };
    }
    this.#acpAgents = acpAgents;
    this.#sessions = {
      agentDir,
      sessionDir: path.join(options.swarmDir, "sessions"),
      workerExtensions: options.workerExtensions,
      workerSkills: options.workerSkills,
      workerContextFiles: options.workerContextFiles,
      workerThinkingLevel: options.workerThinkingLevel,
      customTools: options.customTools,
      createSession: options.createSession,
      createBaseLoader: options.createBaseLoader,
      resourceCache: this.#resources,
    };
  }

  static async open(options: WorkerRuntimeOptions): Promise<WorkerRuntime> {
    return new WorkerRuntime(options, options.agentDir ?? getAgentDir());
  }

  isLive(name: string): boolean {
    return this.#liveSession(name) !== undefined;
  }

  lastActivityAt(name: string): number | undefined {
    return this.#liveSession(name)?.lastActivityAt;
  }

  /** Number of idle `[done]` workers eligible to hibernate to `stopped` to free live slots. */
  reclaimableCount(exclude?: ReadonlySet<string>): number {
    return this.#hibernateCandidates(exclude).length;
  }

  /**
   * Hibernates up to `needed` idle `[done]` workers (LRU by `lastActivityAt`) to `stopped`,
   * preserving their `sessionFile` and park state so a later `@mention` revives them transparently.
   */
  async reclaimSlots(needed: number, exclude?: ReadonlySet<string>): Promise<number> {
    if (needed <= 0 || this.#closed) return 0;
    const tried = new Set<string>(exclude);
    let reclaimed = 0;
    while (reclaimed < needed && !this.#closed) {
      const candidate = this.#hibernateCandidates(tried)[0];
      if (candidate === undefined) break;
      tried.add(candidate);
      const ok = await this.#hibernateOne(candidate, exclude);
      if (ok) reclaimed += 1;
    }
    return reclaimed;
  }

  /**
   * A read-only copy of a live worker's conversation, or `undefined` while the member is not live.
   * The array and the set are fresh copies, so a caller cannot reorder or extend the session's
   * history; the message objects inside are the session's own and must not be mutated. Pi 1.8
   * prepends a runtime-only `system` message (tool-change sections) to `session.messages`; it is
   * never part of the conversation a reader sees, so it is left out of the copy.
   */
  transcript(name: string): LiveTranscript | undefined {
    const live = this.#liveSession(name);
    if (live === undefined) return undefined;
    const { session } = live;
    return {
      sessionId: session.sessionId,
      messages: session.messages.filter((message) => message.role !== "system"),
      streaming: session.state.streamingMessage,
      pendingToolCalls: new Set(session.state.pendingToolCalls),
    };
  }

  /** The live worker's session id, copying nothing; `undefined` while the member is not live. */
  liveSessionId(name: string): string | undefined {
    return this.#liveSession(name)?.session.sessionId;
  }

  /**
   * Subscribes a display listener to a live worker's session events, or returns `undefined` while the
   * member is not live. It changes no member state, writes no roster and prompts nothing. A throwing
   * listener is swallowed here: it must never break the session's emit or the runtime's own
   * (drained) event handler registered on the same session.
   */
  observe(name: string, listener: SessionListener): Unsubscribe | undefined {
    const live = this.#liveSession(name);
    if (live === undefined) return undefined;
    return live.session.subscribe((event) => {
      try {
        listener(event);
      } catch {
        // A display bug is not the worker's failure.
      }
    });
  }

  reservedCount(): number {
    return this.#reserved.size;
  }

  sessionFile(name: string): string | undefined {
    const live = this.#liveSession(name);
    if (live !== undefined) return live.session.sessionFile;
    return this.#roster.get(name)?.sessionFile ?? undefined;
  }

  tickMonitor(name: string, text: string): Promise<boolean> {
    const run = this.#tickMonitor(name, text);
    // A tick may revive a stopped monitor: `shutdown` drains it like any other handler.
    this.#track(
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async #tickMonitor(name: string, text: string): Promise<boolean> {
    if (this.#closed || !isMonitorName(name)) return false;
    const member = this.#roster.get(name);
    if (member === undefined) return false;
    if (member.status === "stopped") {
      const warning = await this.#revive(name, []);
      if (warning !== null || this.#closed || this.#roster.get(name)?.status !== "active") {
        return false;
      }
    } else if (member.state !== "waiting") {
      return false;
    }
    const entry = this.#live.get(name);
    if (entry === undefined || entry.disposed) return false;
    if (
      entry.dispatching ||
      entry.failing ||
      entry.session.isStreaming ||
      entry.pending.length > 0
    ) {
      return false;
    }
    return await this.#dispatch(name, text);
  }

  async post(
    caller: string,
    text: string,
    mentions?: readonly string[],
  ): Promise<{ seq: number; mentions: string[]; warnings: string[] }> {
    if (this.#closed) throw new Error("the swarm is shutting down");
    this.#assertActiveCaller(caller);
    const liveBefore = this.#liveSession(caller);
    const turnBefore = liveBefore?.turn;
    const receipt = await this.#board.postMessage({
      member: caller,
      text,
      ...(mentions === undefined ? {} : { mentions }),
      allowed: () => (this.#closed ? "the swarm is shutting down" : this.#inactiveReason(caller)),
    });
    const live = this.#liveSession(caller);
    // A mention can start the next turn while the post is being written; that turn owns `done`.
    if (live !== undefined && live === liveBefore && live.turn === turnBefore) {
      live.lastActivityAt = Date.now();
      if (!isMonitorName(caller)) live.done = isDonePost(text);
    }
    const warnings = await this.#revivalWarnings(receipt.seq);
    receipt.warnings = capWarnings([...receipt.warnings, ...warnings]);
    return receipt;
  }

  async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
    let released = false;
    const turn = input.briefOrder?.turn;
    const releaseTurn = (): void => {
      if (released) return;
      released = true;
      const release = input.briefOrder?.release;
      if (release === undefined) return;
      if (turn === undefined) release();
      else void turn.then(release, release);
    };
    this.#spawning.set(input.caller, (this.#spawning.get(input.caller) ?? 0) + 1);
    const run = this.#startSpawn(input, releaseTurn).finally(() => {
      releaseTurn();
      const left = (this.#spawning.get(input.caller) ?? 1) - 1;
      if (left > 0) this.#spawning.set(input.caller, left);
      else this.#spawning.delete(input.caller);
    });
    // `shutdown` drains an in-flight spawn within its deadline.
    this.#track(
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async #startSpawn(input: SpawnWorkerInput, releaseTurn: () => void): Promise<SpawnedWorker> {
    if (this.#closed) throw new Error("the swarm is shutting down and cannot spawn a worker");
    if (input.brief.trim() === "") throw new Error(`swarm(add) for "${input.name}" needs a brief`);

    let parentCwd: string;
    if (input.caller === COORDINATOR) {
      parentCwd = this.#options.coordinatorCwd;
    } else {
      const spawnerPath = this.#roster.get(input.caller)?.workspaceRecord?.path;
      if (spawnerPath === undefined) {
        throw new Error(`spawner "${input.caller}" has no workspace path`);
      }
      parentCwd = spawnerPath;
    }

    const resolved = await this.#resolveModel(input.model);
    if (this.#closed) throw new Error("the swarm is shutting down and cannot spawn a worker");
    // Unsupported ACP uses fail before a row or workspace exists, never by falling back to Pi.
    if (resolved.acp && input.forkFrom !== undefined) {
      throw new Error(
        `cannot fork into the ACP model "${clipText(input.model)}": ACP workers start a fresh session`,
      );
    }
    if (resolved.acp && isMonitorName(input.name)) {
      throw new Error(
        `monitor "${clipText(input.name)}" cannot run on the ACP model "${clipText(input.model)}": an ACP worker posts its reply every turn and would wake its spawner`,
      );
    }
    const spawnStartSeq = this.#board.head();
    if (this.#reserved.has(input.name) || this.#starting.has(input.name)) {
      throw new Error(`member "${input.name}" is already starting or reviving`);
    }
    // A helper still starting under a killed member of this name would bind to the new one.
    if (this.#spawning.has(input.name)) {
      throw new Error(
        `cannot reuse member name "${input.name}": helpers it added are still starting`,
      );
    }
    const limit = this.#options.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
    const exclude = new Set<string>([input.caller, input.name]);
    let liveNow = liveWorkerCount(this.#roster.members()) + this.#reserved.size;
    if (liveNow >= limit) {
      await this.reclaimSlots(liveNow - limit + 1, exclude);
      if (this.#closed) throw new Error("the swarm is shutting down and cannot spawn a worker");
      if (this.#reserved.has(input.name) || this.#starting.has(input.name)) {
        throw new Error(`member "${input.name}" is already starting or reviving`);
      }
      if (this.#spawning.has(input.name)) {
        throw new Error(
          `cannot reuse member name "${input.name}": helpers it added are still starting`,
        );
      }
      liveNow = liveWorkerCount(this.#roster.members()) + this.#reserved.size;
    }
    if (liveNow >= limit) {
      throw new Error(
        `cannot add 1 worker: ${liveNow} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`,
      );
    }
    this.#reserved.add(input.name);
    this.#starting.add(input.name);

    let workspaceRecord: WorkspaceRecord;
    let workspaceWarnings: string[];
    let session: WorkerSession;
    try {
      try {
        await this.#roster.add({
          name: input.name,
          spawner: input.caller,
          model: input.model,
          spawnSeq: spawnStartSeq,
          ...(input.workspace === "inherit"
            ? {
                workspaceRecord: {
                  mode: input.workspace,
                  path: parentCwd,
                  managed: false,
                  cleanupPending: false,
                  repoRoot: null,
                },
              }
            : {}),
        });
      } finally {
        this.#reserved.delete(input.name);
      }

      // Recorded before it exists, so a quit or crash mid-spawn leaves nothing untracked. A kill
      // that already landed keeps the removal pending. Inherit was persisted atomically with add.
      let recorded = input.workspace === "inherit";
      const recordWorkspace = (record: WorkspaceRecord) => {
        recorded = true;
        if (this.#closed) throw new Error("the swarm is shutting down");
        const killed = this.#roster.get(input.name)?.status === "killed";
        return this.#roster.update(input.name, {
          workspaceRecord: { ...record, cleanupPending: record.managed && killed },
        });
      };

      try {
        const prepared = await this.#workspace.prepareWithWarnings(
          input.name,
          input.workspace,
          parentCwd,
          recordWorkspace,
        );
        workspaceRecord = prepared.record;
        workspaceWarnings = prepared.warnings;
      } catch (error) {
        if (await this.#canWriteRoster()) {
          await this.#roster.remove(input.name).catch(() => undefined);
        }
        throw error;
      }

      try {
        // Every workspace is recorded before a session can create files in it, so a kill that
        // lands during startup sees the helper in `#workspaceDependents`. This also covers an
        // existing directory `prepare` does not announce in advance and a kill that already landed.
        const killed = this.#roster.get(input.name)?.status === "killed";
        if (!recorded || killed) {
          await recordWorkspace(workspaceRecord);
        }
        // Opening a session costs the shutdown's grace period: a shutdown since prepare skips it.
        if (this.#closed) throw new Error("the swarm is shutting down");
        if (this.#roster.get(input.name)?.status === "killed") {
          throw new Error(`worker "${clipText(input.name)}" was killed while starting`);
        }
        session = await resolved.open({
          cwd: workspaceRecord.path,
          repoRoot: this.#cacheRootFor(input.name),
          model: resolved.model,
          worker: { name: input.name },
          forkFrom: input.forkFrom,
        });
      } catch (error) {
        await this.#rollbackSpawn(input.name, workspaceRecord);
        throw new Error(`worker "${input.name}" could not start a session: ${detail(error)}`, {
          cause: error,
        });
      }
    } catch (error) {
      this.#starting.delete(input.name);
      throw error;
    }

    const live: LiveWorker = {
      session,
      unsubscribe: () => undefined,
      pending: [],
      heldBelowCursor: new Set(),
      omitted: 0,
      nudgedSeq: 0,
      watching: false,
      failure: null,
      dispatching: false,
      unbriefed: false,
      failing: false,
      disposed: false,
      switching: false,
      done: false,
      turn: 0,
      acp: resolved.acp,
      acpSteer: resolved.acpSteer,
      reply: null,
      lastActivityAt: Date.now(),
      injected: [],
      injectRefused: false,
      spawnChecks: true,
    };
    live.unsubscribe = this.#observe(input.name, session);
    this.#live.set(input.name, live);

    let abandoned = false;
    const abandon = async (): Promise<never> => {
      abandoned = true;
      const cleanup = await this.#rollbackSpawn(input.name, workspaceRecord, live);
      const pending = cleanup.status === "cleanup_pending" ? `; ${cleanup.warning}` : "";
      const cause = this.#closed ? "was abandoned by shutdown" : "was killed";
      throw new Error(`worker "${clipText(input.name)}" ${cause} while starting${pending}`);
    };

    const stillLive = (): boolean => {
      if (live.disposed || this.#closed) return false;
      const current = this.#roster.get(input.name);
      return current !== undefined && current.status !== "killed";
    };

    try {
      await input.briefOrder?.turn;

      if (!stillLive()) await abandon();

      const briefText = input.brief.trimEnd();
      const receipt = await this.#board.postMessage({
        member: input.caller,
        text: `@${input.name} ${briefText}`,
        offload: false,
      });
      releaseTurn();

      if (!stillLive()) await abandon();

      await this.#roster.update(input.name, {
        sessionFile: session.sessionFile ?? null,
      });

      if (!stillLive()) await abandon();

      // Catch any mention that landed in the spawn window before the brief was posted.
      const window = this.#board.wait({
        member: input.name,
        since: spawnStartSeq,
        mentionsOnly: true,
      });
      this.#board.unregisterWait(input.name);
      if (window.status === "unread") {
        const earlier = window.posts.filter((post) => post.seq !== receipt.seq);
        for (const post of earlier) {
          if (post.seq < receipt.seq) live.heldBelowCursor.add(post.seq);
        }
        if (earlier.length > 0) live.pending.push(...earlier);
        if (window.omitted !== undefined && window.omitted > 0) {
          live.omitted += window.omitted;
        }
      }

      this.#roster.setLiveState(input.name, "working");
      const briefed = await this.#dispatchBrief(input.name, workspaceRecord, {
        seq: receipt.seq,
        member: input.caller,
        text: briefText,
      });
      if (!stillLive()) await abandon();
      if (!briefed) {
        live.unbriefed = true;
        // Durable, because only this tells a later revival that a missing transcript is expected.
        // Unwritten, the revival is refused, which is the safe direction.
        if (await this.#canWriteRoster()) {
          await this.#roster
            .update(input.name, { unbriefedSeq: receipt.seq })
            .catch(() => undefined);
        }
      }
      // No await between this final check and the return: kill still defers workspace removal here.
      if (!stillLive()) await abandon();
      live.spawnChecks = false;

      return {
        name: input.name,
        state: "working",
        model: input.model,
        sessionFile: session.sessionFile ?? null,
        workspaceRecord,
        briefSeq: receipt.seq,
        briefWarnings: [...workspaceWarnings, ...receipt.warnings],
      };
    } catch (error) {
      if (!abandoned) await this.#rollbackSpawn(input.name, workspaceRecord, live);
      throw error;
    } finally {
      // Released only here: until the spawn settles it may still remove this name's workspace and
      // row, so a replacement must not exist yet.
      this.#starting.delete(input.name);
    }
  }

  /**
   * Disposes any live session for a spawn that failed or was killed, cleans its workspace, and
   * records the outcome (pending cleanup, cleared pending flag, or a removed row).
   */
  async #rollbackSpawn(
    name: string,
    workspaceRecord: WorkspaceRecord,
    live?: LiveWorker,
  ): Promise<CleanupResult> {
    this.#board.unregisterWait(name);
    if (live !== undefined) await this.#beginClose(name, live);
    const cleanup = await this.#workspace.cleanup(name, workspaceRecord);
    if (!(await this.#canWriteRoster())) return cleanup;
    if (cleanup.status === "cleanup_pending") {
      await this.#roster
        .update(name, {
          status: "killed",
          workspaceRecord: { ...workspaceRecord, cleanupPending: true },
        })
        .catch(() => undefined);
      return cleanup;
    }
    const current = this.#roster.get(name);
    if (current?.status === "killed") {
      if (current.workspaceRecord?.cleanupPending === true) {
        await this.#roster
          .update(name, { workspaceRecord: { ...workspaceRecord, cleanupPending: false } })
          .catch(() => undefined);
      }
    } else if (current !== undefined) {
      await this.#roster.remove(name).catch(() => undefined);
    }
    return cleanup;
  }

  kill(name: string): Promise<KilledWorker> {
    const previous = this.#kills.get(name);
    const run = (
      previous === undefined
        ? Promise.resolve()
        : previous.then(
            () => undefined,
            () => undefined,
          )
    ).then(() => this.#kill(name));
    this.#kills.set(name, run);
    const clear = (): void => {
      if (this.#kills.get(name) === run) this.#kills.delete(name);
    };
    void run.then(clear, clear);
    return run;
  }

  /**
   * Marks a live worker closed and starts its one close, returning the in-flight close promise.
   * A second caller awaits the same close instead of treating `disposed` as a finished close.
   */
  #beginClose(
    name: string,
    live: LiveWorker,
    options?: { abort?: boolean; graceMs?: number },
  ): Promise<void> {
    if (live.closing !== undefined) return live.closing;
    live.disposed = true;
    try {
      live.unsubscribe();
    } catch {
      // A failing unsubscribe must not skip closing the session.
    }
    if (this.#live.get(name) === live) this.#live.delete(name);
    let resolveClose!: () => void;
    const close = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    live.closing = close;
    this.#closing.set(name, close);
    void (async () => {
      try {
        if (options?.abort !== false) await abortQuietly(live.session);
        await disposeQuietly(live.session, options?.graceMs);
      } finally {
        if (this.#closing.get(name) === close) this.#closing.delete(name);
        resolveClose();
      }
    })().catch(() => undefined);
    return close;
  }

  async #kill(name: string): Promise<KilledWorker> {
    if (this.#closed) throw new Error("the swarm is shutting down");
    const member = this.#roster.get(name);
    if (member === undefined) throw new Error(`unknown member "${clipText(name)}"`);
    if (member.name === COORDINATOR) throw new Error("the coordinator record cannot be killed");
    if (member.status === "killed") throw new Error(`member "${clipText(name)}" is already killed`);

    const record = member.workspaceRecord;
    // A spawn that will still see this kill removes its own workspace: one owner per removal.
    const spawning = this.#live.get(name);
    const starting =
      this.#starting.has(name) && (spawning === undefined || spawning.spawnChecks === true);

    this.#board.unregisterWait(name);
    const live = this.#live.get(name);
    if (live !== undefined) await this.#beginClose(name, live);

    // The intent to delete is durable before anything is deleted.
    const patch: RosterPatch = { status: "killed", parkedOn: null, parkedMode: null };
    if (record?.managed) patch.workspaceRecord = { ...record, cleanupPending: true };
    await this.#roster.update(name, patch);
    // Drain roster writes queued by in-flight helper adds before reading dependents: a helper
    // that committed its workspace record during this kill must keep the directory alive.
    await this.#roster.flush();
    // Listed only now: until the row was killed, an in-flight add could still land a helper.
    const orphans = this.#roster
      .members()
      .filter((helper) => helper.spawner === name && helper.status !== "killed")
      .map((helper) => helper.name);

    // A revival still opening a session in the workspace disposes it once it sees the kill; the
    // workspace is removed only after that, never under a session being created.
    const revival = this.#revivals.get(name);
    if (revival !== undefined && !revival.done) await revival.outcome.catch(() => undefined);
    // A hibernating session is still closing in this workspace until its dispose settles, so wait
    // for it before removing the directory underneath a session that may still be writing.
    const hibernating = this.#hibernating.get(name);
    if (hibernating !== undefined) await hibernating.catch(() => undefined);
    const closingNow = this.#closing.get(name);
    if (closingNow !== undefined) await closingNow.catch(() => undefined);

    let cleanup: CleanupResult = { status: "noop" };
    if (record !== null && !starting) {
      const dependents = record.managed ? this.#workspaceDependents(record.path, name) : [];
      if (dependents.length > 0) {
        // A live helper inherits this directory: keep it until the last dependent is gone; the
        // pending flag on the killed row records the debt.
        cleanup = {
          status: "cleanup_pending",
          warning: `workspace "${name}" is still used by ${dependents.join(", ")}`,
        };
      } else {
        cleanup = await this.#workspace.cleanup(name, record);
        if (record.managed && cleanup.status !== "cleanup_pending") {
          await this.#roster.update(name, {
            workspaceRecord: { ...record, cleanupPending: false },
          });
        }
      }
    }
    await this.#cleanupPendingWorkspaces();
    return {
      name,
      workspace: { status: cleanup.status },
      ...(orphans.length > 0 ? { orphans } : {}),
    };
  }

  async retryPendingCleanup(): Promise<void> {
    for (const member of this.#roster.members()) {
      const record = member.workspaceRecord;
      if (record === null) continue;
      // A spawn that never reached its brief: nothing to revive, only a workspace to reclaim.
      const orphaned = record.managed && member.status === "stopped" && member.sessionFile === null;
      if (!orphaned && !(member.status === "killed" && record.cleanupPending)) continue;
      if (record.managed && this.#workspaceDependents(record.path, member.name).length > 0)
        continue;
      const cleaned = await this.#workspace.cleanup(member.name, record);
      if (orphaned) {
        if (cleaned.status !== "cleanup_pending") await this.#roster.remove(member.name);
        else {
          await this.#roster.update(member.name, {
            status: "killed",
            workspaceRecord: { ...record, cleanupPending: true },
          });
        }
        continue;
      }
      if (cleaned.status !== "cleaned") continue;
      await this.#roster.update(member.name, {
        workspaceRecord: { ...record, cleanupPending: false },
      });
    }
  }

  async switchModel(
    caller: string,
    name: string,
    ref: string,
  ): Promise<{ model: string; state: RosterState; switched: "self" | "waiting" | "stopped" }> {
    const callerIdentity = caller === COORDINATOR ? undefined : this.#roster.get(caller);
    const { model, thinkingLevel } = await this.#resolveModel(ref);
    const parsedRequested = parseAcpModelRef(ref, this.#acpAgents);
    const requestedAgent = parsedRequested.kind === "ok" ? parsedRequested.ref.agent : undefined;
    const assertRuntimeKind = (target: RosterMember): void => {
      const currentAgent = acpAgentOfModelRef(target.model, this.#acpAgents);
      if (target.name === COORDINATOR && requestedAgent !== undefined) {
        throw new Error(
          `the coordinator cannot run on the ACP model "${clipText(ref)}": the coordinator is Pi's own session`,
        );
      }
      // Persisted session ids belong to the originating ACP server and cannot be resumed by a
      // different CLI process, so switching is allowed only between Pi models or within one ACP agent.
      if (requestedAgent !== currentAgent) {
        throw new Error(
          `cannot switch "${clipText(target.name)}" between ${currentAgent ?? "Pi"} and ${requestedAgent ?? "Pi"} models: their session histories are not interchangeable; add a new worker instead`,
        );
      }
    };
    const callerNow = caller === COORDINATOR ? undefined : this.#roster.get(caller);
    if (
      caller !== COORDINATOR &&
      (callerIdentity === undefined ||
        callerNow === undefined ||
        callerNow.status !== "active" ||
        callerNow.sessionFile !== callerIdentity.sessionFile ||
        callerNow.workspaceRecord?.path !== callerIdentity.workspaceRecord?.path ||
        callerNow.spawnSeq !== callerIdentity.spawnSeq)
    ) {
      this.#assertActiveCaller(caller);
      throw new Error(`"${clipText(caller)}" changed identity and cannot act`);
    }
    this.#assertActiveCaller(caller);
    let member = this.#roster.get(name);
    if (member === undefined) throw new Error(`unknown member "${clipText(name)}"`);
    if (member.status === "killed") throw new Error(`member "${clipText(name)}" is killed`);
    assertRuntimeKind(member);

    const hibernating = this.#hibernating.get(name);
    if (hibernating !== undefined) {
      await hibernating.catch(() => undefined);
      this.#assertActiveCaller(caller);
      member = this.#roster.get(name);
      if (member === undefined) throw new Error(`unknown member "${clipText(name)}"`);
      if (member.status === "killed") throw new Error(`member "${clipText(name)}" is killed`);
      assertRuntimeKind(member);
    }

    if (member.status === "stopped") {
      // A stopped worker whose revival is already opening must end active with the new model, not
      // have its roster model diverge from the session that finishes opening.
      const revival = this.#revivals.get(name);
      if (revival !== undefined && !revival.done) {
        await revival.outcome.catch(() => undefined);
        this.#assertActiveCaller(caller);
        member = this.#roster.get(name);
        if (member === undefined) throw new Error(`unknown member "${clipText(name)}"`);
        if (member.status === "killed") throw new Error(`member "${clipText(name)}" is killed`);
        assertRuntimeKind(member);
      }
    }

    if (member.status === "stopped") {
      // Store the reference without opening the session: starting an ACP server to check a
      // model would open it; a wrong name is reported at revival, where it can be switched again.
      await this.#roster.update(name, { model: ref });
      return { model: ref, state: "stopped", switched: "stopped" };
    }

    const live = this.#liveSession(name);
    if (live === undefined)
      throw new Error(`member "${clipText(name)}" has no live session to switch`);

    if (name !== caller && member.state !== "waiting") {
      throw new Error(
        `member "${clipText(name)}" is ${member.state}; wait for it to finish or switch a waiting/stopped member`,
      );
    }

    const previousRef = member.model;
    live.switching = true;
    try {
      const previousModel = live.session.model;
      let modelChanged = false;
      try {
        await live.session.setModel(model);
        modelChanged = true;
        // A kill of the target or of the caller may have landed while the model was being set.
        if (live.disposed || this.#roster.get(name)?.status !== "active") {
          throw new Error(
            `member "${clipText(name)}" was killed while its model was being switched`,
          );
        }
        this.#assertActiveCaller(caller);
        // Only an explicit suffix overrides the level Pi's `setModel` picks.
        if (thinkingLevel !== undefined) {
          await live.session.setThinkingLevel(thinkingLevel);
          // A kill of the target or the caller may have landed while the level was being set.
          if (live.disposed || this.#roster.get(name)?.status !== "active") {
            throw new Error(
              `member "${clipText(name)}" was killed while its model was being switched`,
            );
          }
          this.#assertActiveCaller(caller);
        } else if (live.acp) {
          // ACP's setModel cleared every explicit level; reapply the configured default (ignoring
          // a level this model does not offer) just like a fresh connect.
          await live.session.resetThinkingLevel?.();
          if (live.disposed || this.#roster.get(name)?.status !== "active") {
            throw new Error(
              `member "${clipText(name)}" was killed while its model was being switched`,
            );
          }
          this.#assertActiveCaller(caller);
        }
      } catch (error) {
        // `setModel` itself applies a default thinking level before returning; if that or the
        // explicit suffix throws, restore the previous model and level so the live and roster
        // models agree. ACP `setModel` clears the level even when the model id is unchanged, so
        // that level still needs restoring after a failed same-model switch.
        if (!live.disposed && previousModel !== undefined) {
          let restoreLevel = live.acp && modelChanged;
          const current = live.session.model;
          if (current?.provider !== previousModel.provider || current?.id !== previousModel.id) {
            try {
              await live.session.setModel(previousModel);
            } catch {
              restoreLevel = false;
            }
          }
          if (restoreLevel) {
            const previousParsed =
              previousRef === null ? undefined : parseAcpModelRef(previousRef, this.#acpAgents);
            const previousLevel =
              previousParsed?.kind === "ok" ? previousParsed.ref.thinkingLevel : undefined;
            if (previousLevel !== undefined) {
              await Promise.resolve()
                .then(() => live.session.setThinkingLevel(previousLevel))
                .catch(() => undefined);
            } else {
              await Promise.resolve()
                .then(() => live.session.resetThinkingLevel?.())
                .catch(() => undefined);
            }
          }
        }
        throw error;
      }
      if (name === caller) {
        const updated = await this.#roster.update(name, { model: ref });
        return { model: ref, state: updated.state, switched: "self" };
      }

      await this.#roster.update(name, { model: ref });
      // A wake that landed during the awaits above owns the next turn; prompting over it aborts it.
      if (live.dispatching || live.failing || live.pending.length > 0 || live.session.isStreaming) {
        const state = this.#roster.get(name)?.state ?? "working";
        return { model: ref, state, switched: "waiting" };
      }
      this.#board.unregisterWait(name);
      await this.#dispatch(
        name,
        `"${clipText(caller)}" switched your model to "${clipText(ref)}". Continue your unfinished work.`,
      );
      return { model: ref, state: "working", switched: "waiting" };
    } finally {
      live.switching = false;
    }
  }

  #inactiveReason(caller: string): string | undefined {
    if (caller === COORDINATOR) return undefined;
    const status = this.#roster.get(caller)?.status;
    return status === "active"
      ? undefined
      : `"${clipText(caller)}" is ${status ?? "unknown"} and cannot act`;
  }

  #assertActiveCaller(caller: string): void {
    const reason = this.#inactiveReason(caller);
    if (reason !== undefined) throw new Error(reason);
  }

  endCatchUp(name: string): void {
    const live = this.#live.get(name);
    if (live !== undefined) live.watching = false;
  }

  wake(
    member: string,
    posts: readonly BoardPost[],
    omitted = 0,
    mentionsOnly?: boolean,
  ): Promise<void> {
    const run = this.#wake(member, posts, omitted, mentionsOnly).catch((error: unknown) =>
      this.#reportHandlerFailure(member, error),
    );
    this.#track(run);
    return run;
  }

  async #wake(
    member: string,
    posts: readonly BoardPost[],
    omitted: number,
    mentionsOnly?: boolean,
  ): Promise<void> {
    if (this.#closed) return;
    const hibernating = this.#hibernating.get(member);
    if (hibernating !== undefined) await hibernating.catch(() => undefined);
    if (this.#closed) return;
    const live = this.#live.get(member);
    const reviving = live === undefined || live.disposed;
    const stoppedMember = reviving ? this.#roster.get(member) : undefined;
    const holdsPark = stoppedMember?.status === "stopped";
    // A stopped member's park was persisted at its first undelivered post, but the board only
    // routes the batch that woke it; posts queued before the stop sit behind that batch.
    // Scan from the persisted park point and deliver them together with the waking posts.
    let deliverPosts = posts;
    if (holdsPark) {
      const mode = mentionsOnly ?? stoppedMember.parkedMode !== "anything";
      const armed =
        stoppedMember.parkedOn !== null && stoppedMember.parkedOn !== undefined
          ? this.#board.arm(member, stoppedMember.parkedOn, mode)
          : this.#board.arm(
              member,
              posts.reduce((highest, post) => Math.max(highest, post.seq), 0),
              mode,
            );
      if (armed.status === "unread") {
        const bySeq = new Map<number, BoardPost>();
        for (const post of [...armed.posts, ...posts]) bySeq.set(post.seq, post);
        deliverPosts = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
        // The waking batch already counted the posts its cap omitted; the scan recounts the
        // same ones, so take the larger count rather than adding them.
        omitted = Math.max(omitted, armed.omitted ?? 0);
      }
      // Re-register the park at the merged batch's head so a post landing during the revival
      // is routed to this same reopen instead of finding no subscription.
      this.#armPark(member, deliverPosts, mentionsOnly);
    }
    if (reviving) await this.#revive(member, deliverPosts);

    const target = this.#live.get(member);
    if (target === undefined || target.disposed) {
      if (this.#roster.get(member)?.status === "stopped")
        this.#armPark(member, deliverPosts, mentionsOnly);
      return;
    }
    this.#board.unregisterWait(member);
    if (mentionsOnly === false) target.watching = true;
    // A wake that joined this revival may re-deliver a post an earlier wake already queued.
    const queued = new Set(target.pending.map((post) => post.seq));
    target.pending.push(...deliverPosts.filter((post) => !queued.has(post.seq)));
    // A second wake joining this revival rescans the same park point and recounts the same
    // omitted posts; keep the larger count instead of adding them twice.
    if (omitted > 0) target.omitted = Math.max(target.omitted, omitted);
    // ACP posts that triggered a revival stay queued for the flush after the revived
    // session's first turn settles: injecting them into a redispatch brief turn would merge
    // the brief's reply with theirs into one post. Mentions arriving after revival inject.
    if (!reviving || !target.acp) this.#nudge(member, target);
    this.#track(
      this.#flushWakes(member).catch((error: unknown) =>
        this.#failWorker(member, promptFailure(detail(error))).catch((err: unknown) =>
          this.#reportHandlerFailure(member, err),
        ),
      ),
    );
  }

  /**
   * Tells a worker mid-turn, before its next model request, that posts mention it. The posts stay
   * queued: `read_board` drops them, and settling delivers whatever the worker did not read.
   */
  #nudge(name: string, live: LiveWorker): void {
    if (live.disposed || live.failing || !live.session.isStreaming) return;
    const { readSeq } = this.#board.counters(name);
    const first = live.pending.find(
      (post) =>
        post.seq > readSeq &&
        !live.heldBelowCursor.has(post.seq) &&
        !this.#board.isDelivered(name, post.seq),
    );
    if (first === undefined || !live.pending.some((post) => post.seq > live.nudgedSeq)) return;
    if (live.acp) {
      // Inject immediately, with no debounce: each wake's queued posts become one added prompt
      // on the open turn, so running tools keep their results. `nudgedSeq` advances only past
      // this batch, so a later mention in the same turn injects again instead of waiting.
      // Cursor and delivered commits stay deferred until a clean settlement (see
      // `#commitInjected`): `readSeq` only moves forward and `delivered` only grows, so a
      // commit now could not be rolled back if this prompt is refused or the turn fails.
      if (live.acpSteer === "queue" || live.injectRefused) return;
      const batchPosts = live.pending.filter(
        (post) =>
          (post.seq > readSeq || live.heldBelowCursor.has(post.seq)) &&
          !this.#board.isDelivered(name, post.seq),
      );
      if (batchPosts.length === 0) return;
      const batchSeqs = new Set(batchPosts.map((post) => post.seq));
      live.pending = live.pending.filter((post) => !batchSeqs.has(post.seq));
      const batch = { posts: batchPosts, omitted: live.omitted };
      live.omitted = 0;
      live.injected.push(batch);
      live.nudgedSeq = batchPosts.reduce((max, post) => Math.max(max, post.seq), 0);
      const content = this.#wakeContent(name, batchPosts, batch.omitted);
      let accepted = false;
      try {
        accepted =
          live.session.injectPrompt?.(content, {
            onRefused: () => this.#requeueInjectedBatch(live, batch),
          }) ?? false;
      } catch {
        accepted = false;
      }
      if (!accepted) this.#requeueInjectedBatch(live, batch);
      return;
    }
    live.nudgedSeq = Number.POSITIVE_INFINITY;
    this.#track(
      live.session
        .sendCustomMessage(
          {
            customType: NUDGE_TYPE,
            content: `[board] New posts mention you. Before continuing, call read_board({ since: ${first.seq - 1}, addressed_only: true }); if you already read them, carry on.`,
            display: true,
            details: undefined,
          },
          { deliverAs: "steer" },
        )
        .catch(() => {
          // The posts are still queued, so settling delivers them.
          live.nudgedSeq = 0;
        }),
    );
  }

  async dispose(): Promise<void> {
    for (const [name, live] of [...this.#live]) {
      await this.#beginClose(name, live);
    }
    await this.#settleHandlers();
    this.#revivals.clear();
    this.#resources.clear();
  }

  async shutdown(timeoutMs: number): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    // A turn started by an anything-mode wake still owes its catch-up: keep the mode for revival.
    for (const [name, worker] of this.#live) {
      if (worker.watching && !this.#board.isParked(name)) {
        this.#board.park(name, this.#board.counters(name).readSeq, false);
      }
    }
    const live = [...this.#live.entries()];
    this.#live.clear();
    const deadlineAt = performance.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closes: { worker: LiveWorker; finish: () => void; started: boolean }[] = [];
    try {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      const aborts: Promise<void>[] = [];
      for (const [name, worker] of live) {
        worker.disposed = true;
        try {
          worker.unsubscribe();
        } catch {
          // A failing unsubscribe must not skip closing this worker.
        }
        let resolveClose!: () => void;
        const closing = new Promise<void>((resolve) => {
          resolveClose = resolve;
        });
        worker.closing = closing;
        this.#closing.set(name, closing);
        const finish = (): void => {
          if (this.#closing.get(name) === closing) this.#closing.delete(name);
          resolveClose();
        };
        closes.push({ worker, finish, started: false });
        aborts.push(abortQuietly(worker.session));
      }
      await Promise.race([Promise.all(aborts), deadline]);
      // shutdownTimeoutMs is configurable, so a fixed grace could outlast the deadline; each session
      // gets only the time left before it, and waits for the close are bounded by that deadline.
      const graceMs = Math.max(0, deadlineAt - performance.now());
      const pending = closes.map((entry) => {
        entry.started = true;
        return (async () => {
          try {
            await entry.worker.session.dispose(graceMs);
          } catch {
            // A failing close must not skip the remaining workers or the deadline.
          } finally {
            entry.finish();
          }
        })();
      });
      await Promise.race([Promise.all(pending), deadline]);
      await Promise.race([this.#settleHandlers(), deadline]);
    } finally {
      for (const entry of closes) if (!entry.started) entry.finish();
      if (timer !== undefined) clearTimeout(timer);
    }

    const updates: {
      name: string;
      parkedOn: number | null;
      parkedMode: ParkedMode | null;
      readSeq: number;
    }[] = [];
    let hasNonTrivial = false;
    for (const member of this.#roster.members()) {
      if (member.status === "killed") continue;
      const park = this.#board.parkState(member.name);
      const { readSeq } = this.#board.counters(member.name);
      const parkedOn = park?.since ?? null;
      const parkedMode = park === undefined ? null : park.mentionsOnly ? "mentions" : "anything";
      if (member.name !== COORDINATOR || parkedOn !== null || readSeq > 0) {
        hasNonTrivial = true;
      }
      updates.push({
        name: member.name,
        parkedOn,
        parkedMode,
        readSeq,
      });
    }
    if (hasNonTrivial) {
      await this.#roster.persistShutdown(updates).catch(() => undefined);
    }
    this.#revivals.clear();
    this.#resources.clear();
  }

  #liveSession(name: string): LiveWorker | undefined {
    const live = this.#live.get(name);
    return live === undefined || live.disposed ? undefined : live;
  }

  /**
   * Resolves a reference into the model to drive and one opener shared by spawn and revival.
   * `<agent>#<model>[:<thinking>]` selects the external runtime and never creates Pi's
   * ModelRuntime; every other reference takes the `provider/id[:<thinking>]` path, creating the
   * runtime on the first call that needs one. An explicit thinking level overrides
   * `workerThinkingLevel` for the session it opens.
   */
  async #resolveModel(ref: string): Promise<ResolvedModel> {
    const parsedAcp = parseAcpModelRef(ref, this.#acpAgents);
    if (parsedAcp.kind === "unknown_agent") {
      throw new Error(
        `model "${clipText(ref)}" names unknown ACP agent "${clipText(parsedAcp.agent)}"; configured ACP agents: ${parsedAcp.configured.join(", ")}`,
      );
    }
    if (parsedAcp.kind === "empty_model") {
      throw new Error(`model "${clipText(ref)}" needs a model name after "${parsedAcp.agent}#"`);
    }
    if (parsedAcp.kind === "ok") {
      const { agent, model: modelId, thinkingLevel } = parsedAcp.ref;
      const profile = this.#acpAgents[agent];
      if (profile === undefined) {
        throw new Error(
          `model "${clipText(ref)}" names unknown ACP agent "${clipText(agent)}"; configured ACP agents: ${Object.keys(this.#acpAgents).sort().join(", ")}`,
        );
      }
      if (thinkingLevel !== undefined && profile.thinkingConfigId === undefined) {
        // Reject before any mutation so an explicit thinking request is never silently ignored
        // and no unrevivable reference is written to roster.json.
        throw new Error(
          `model "${clipText(ref)}" asks for thinking level "${thinkingLevel}", but ACP agent "${clipText(agent)}" has no thinkingConfigId`,
        );
      }
      const config: AcpSessionConfig = {
        sessionDir: this.#sessions.sessionDir,
        agent,
        profile,
        ...(this.#sessions.workerThinkingLevel === undefined
          ? {}
          : { workerThinkingLevel: this.#sessions.workerThinkingLevel }),
      };
      const input = {
        model: modelId,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      };
      return {
        model: acpModelFor(agent, modelId),
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        acp: true,
        acpSteer: profile.steer ?? "inject",
        open: (request) => startAcpSession(config, { ...input, cwd: request.cwd }),
        reopen: (request) =>
          reopenAcpSession(config, {
            ...input,
            cwd: request.cwd,
            sessionFile: request.sessionFile,
          }),
      };
    }
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash === ref.length - 1) {
      throw new Error(`model "${clipText(ref)}" must be "provider/id"`);
    }
    const modelRuntime = this.#options.modelRuntime ?? (await defaultModelRuntime(this.#agentDir));
    const parsed = parseModelRef(ref, (provider, id) => modelRuntime.getModel(provider, id));
    if (parsed === undefined) throw new Error(`unknown model "${clipText(ref)}"`);
    const sessions: WorkerSessionConfig = { ...this.#sessions, modelRuntime };
    if (parsed.thinkingLevel !== undefined) sessions.workerThinkingLevel = parsed.thinkingLevel;
    return {
      model: parsed.model,
      ...(parsed.thinkingLevel === undefined ? {} : { thinkingLevel: parsed.thinkingLevel }),
      acp: false,
      acpSteer: "inject",
      open: (request) => startWorkerSession(sessions, request),
      reopen: (request) => reopenWorkerSession(sessions, request),
    };
  }

  #track(promise: Promise<void>): void {
    this.#handlers.add(promise);
    void promise.finally(() => {
      this.#handlers.delete(promise);
    });
  }

  async #settleHandlers(): Promise<void> {
    while (this.#handlers.size > 0) await Promise.allSettled([...this.#handlers]);
  }

  #observe(name: string, session: WorkerSession): () => void {
    return session.subscribe((event) => {
      const live = this.#live.get(name);
      if (live !== undefined && !live.disposed) live.lastActivityAt = Date.now();
      this.#track(
        this.#onEvent(name, event).catch((error: unknown) =>
          this.#reportHandlerFailure(name, error),
        ),
      );
    });
  }

  async #onEvent(name: string, event: AgentSessionEvent): Promise<void> {
    if (event.type === "agent_start") {
      // A post that landed while the prompt was still being prepared could not be steered yet.
      const live = this.#live.get(name);
      if (live !== undefined) this.#nudge(name, live);
      return;
    }
    if (event.type === "message_start") {
      if (event.message.role === "custom" && event.message.customType === NUDGE_TYPE) {
        const live = this.#live.get(name);
        if (live !== undefined) {
          live.nudgedSeq = live.pending.reduce((max, post) => Math.max(max, post.seq), 0);
        }
      }
      return;
    }
    if (event.type === "agent_end") {
      let last: (typeof event.messages)[number] | undefined;
      for (const message of event.messages) {
        if (message.role !== "assistant") continue;
        last = message;
        if (message.usage !== undefined && message.provider && message.model) {
          this.#options.recordUsage?.({
            kind: "subagent",
            provider: message.provider,
            model: message.model,
            usage: message.usage,
            note: name,
          });
        }
      }
      if (last?.role === "assistant" && !event.willRetry) {
        const live = this.#live.get(name);
        if (live !== undefined && !live.disposed) {
          // Pi runs again after a failed run that left a notice queued, so the last run decides.
          live.failure =
            last.stopReason === "error"
              ? {
                  message: last.errorMessage ?? "the turn failed",
                  retryable: isRetryableAssistantError(last),
                }
              : null;
          if (live.acp) {
            // A cancelled turn posts no partial or empty reply; leaving `reply` undefined makes
            // `agent_settled` skip the auto-post and flush queued mentions into the next turn.
            live.reply =
              last.stopReason === "aborted"
                ? undefined
                : last.stopReason === "error"
                  ? null
                  : assistantText(last);
          }
        }
      }
      return;
    }
    if (event.type === "compaction_end") {
      // Compaction's summary call is billed like an assistant step, but its usage
      // never appears in agent_end messages, so forward it from here instead.
      const usage = event.result?.usage;
      const model = this.#live.get(name)?.session.model;
      if (usage !== undefined && model !== undefined) {
        this.#options.recordUsage?.({
          kind: "subagent",
          provider: model.provider,
          model: model.id,
          usage,
          note: name,
        });
      }
      return;
    }
    if (event.type !== "agent_settled") return;

    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    if (live.failure !== null) {
      const failure = live.failure;
      live.failure = null;
      // The turn failed, so its injected mentions were never committed: queue them for the
      // recovery turn instead of dropping them or marking them delivered.
      this.#requeueInjected(live);
      await this.#failWorker(name, failure);
      return;
    }
    if (live.acp) {
      // Commit injected batches only now, on this clean, non-disposed settlement; an aborted
      // settlement (`reply` undefined) re-queues them for the next turn instead.
      if (live.reply === undefined) this.#requeueInjected(live);
      else this.#commitInjected(name, live);
      // Take the turn's reply before the first await: a mention may start the next turn while the
      // board write is pending. Post through `post` so it checks the worker is still active and
      // records the leading `[done]` that lets an idle worker free its slot. The explicit mention
      // replaces parsing the text: rewriting it would break existing code marks, and two agy
      // workers naming each other would otherwise wake each other forever. An empty turn still
      // needs a notice, or its spawner waits for a result that never comes.
      const reply = live.reply;
      live.reply = null;
      if (reply !== undefined) {
        const turn = live.turn;
        const target = this.#reportTarget(name);
        const text =
          reply !== null && reply.length > 0
            ? reply
            : `worker "${name}" ended its turn without a reply`;
        try {
          await this.post(name, text, [target]);
        } catch (error) {
          // A kill or shutdown while the reply write is pending is expected; reporting it would
          // write a spurious handler error post to the board during teardown.
          if (this.#closed || live.disposed || this.#roster.get(name)?.status !== "active") {
            return;
          }
          throw error;
        }
        // A mention may have started the next turn while the reply write was pending; do not let
        // this settled turn's continuation wait, auto-park, or flush wakes against that turn.
        if (live.disposed || live.turn !== turn) return;
      }
    }
    // Prune first, so catch-up decides whether to keep watching from unread posts only.
    this.#dropRead(name, live);
    if (live.watching) this.#catchUp(name, live);
    if (live.pending.length > 0) {
      // Let Pi's _emitAgentSettled finish setting _isEmittingAgentSettled = false before prompt().
      await Promise.resolve();
      await this.#flushWakes(name);
      return;
    }
    if (live.dispatching || live.session.isStreaming) return;
    this.#roster.setLiveState(name, "waiting");
    // A worker's reply reaches no one; only its posts do. One that settles idle without ever having
    // posted would leave its spawner waiting forever, so the spawner hears once. A worker that parked
    // itself with swarm_wait chose to wait, and a monitor posts only alerts; neither is reported.
    const silent =
      !live.acp &&
      !isMonitorName(name) &&
      !this.#board.isParked(name) &&
      this.#board.counters(name).lastPostSeq <= (this.#roster.get(name)?.spawnSeq ?? 0);
    this.#autoPark(name);
    if (silent) {
      await this.#report(
        name,
        `worker "${name}" ended its turn without posting a result; its reply reaches no one, so mention it to ask for the result`,
      );
    }
  }

  /**
   * A turn started by an anything-mode park still owes the member what was posted during it. This
   * repeats until a turn ends with nothing new, or `swarm_wait` ends it (`endCatchUp`).
   */
  #catchUp(name: string, live: LiveWorker): void {
    const queued = new Set(live.pending.map((post) => post.seq));
    const missed = this.#board
      .fromOthers(name, this.#board.counters(name).readSeq)
      .filter((post) => !queued.has(post.seq));
    live.pending = [...live.pending, ...missed].sort((left, right) => left.seq - right.seq);
    // Everything unread is queued again, including what an earlier delivery cap left out.
    live.omitted = 0;
    live.watching = live.pending.length > 0;
  }

  /** The one wake rendering shared by a post-turn flush and a mid-turn inject. */
  #wakeContent(name: string, posts: readonly BoardPost[], omitted: number): string {
    return formatWake(posts, omitted, (kept) => this.#board.expandForDelivery(name, kept)).content;
  }

  /**
   * Advances the cursor and delivered set past a wake batch the member has accepted. An
   * omission documents older skipped posts, so the cursor jumps to the batch's highest seq;
   * otherwise it stops at the first mention outside the batch.
   */
  #commitWake(name: string, posts: readonly BoardPost[], omitted: number): void {
    const highest = posts.reduce((max, post) => Math.max(max, post.seq), 0);
    if (highest === 0) return;
    if (omitted > 0) {
      this.#board.advanceReadSeq(name, highest);
    } else {
      const seen = new Set(posts.map((post) => post.seq));
      this.#board.advanceReadUntilMention(name, highest, seen);
      this.#board.markDelivered(name, seen);
    }
  }

  /**
   * Returns one refused or unwritten injected batch to `pending`, restoring its omission
   * count. `heldBelowCursor` is never cleared by an inject, so spawn-window posts in the
   * batch stay protected from `#dropRead` while they wait for the next turn.
   */
  #requeueInjectedBatch(live: LiveWorker, batch: LiveWorker["injected"][number]): void {
    const index = live.injected.indexOf(batch);
    if (index < 0) return;
    live.injected.splice(index, 1);
    live.injectRefused = true;
    live.omitted += batch.omitted;
    this.#mergePending(live, batch.posts);
  }

  /** Returns every un-committed injected batch to `pending`, for a non-clean settlement. */
  #requeueInjected(live: LiveWorker): void {
    if (live.injected.length === 0) return;
    const batches = live.injected;
    live.injected = [];
    const posts: BoardPost[] = [];
    for (const batch of batches) {
      live.omitted += batch.omitted;
      posts.push(...batch.posts);
    }
    this.#mergePending(live, posts);
  }

  #mergePending(live: LiveWorker, posts: readonly BoardPost[]): void {
    const known = new Set(live.pending.map((post) => post.seq));
    live.pending = [...live.pending, ...posts.filter((post) => !known.has(post.seq))].sort(
      (left, right) => left.seq - right.seq,
    );
  }

  /** Commits injected batches and releases their spawn-window holds, on a clean settlement. */
  #commitInjected(name: string, live: LiveWorker): void {
    const batches = live.injected;
    live.injected = [];
    for (const batch of batches) {
      this.#commitWake(name, batch.posts, batch.omitted);
      for (const post of batch.posts) live.heldBelowCursor.delete(post.seq);
    }
  }

  /** Drops queued posts the member already read, e.g. with `read_board` during its turn. */
  #dropRead(name: string, live: LiveWorker): void {
    const { readSeq } = this.#board.counters(name);
    live.pending = live.pending.filter(
      (post) =>
        (post.seq > readSeq || live.heldBelowCursor.has(post.seq)) &&
        !this.#board.isDelivered(name, post.seq),
    );
    if (live.pending.length === 0) {
      live.omitted = 0;
      live.heldBelowCursor.clear();
    }
  }

  #autoPark(name: string): void {
    if (this.#board.isParked(name)) return;
    const since = Math.max(this.#board.counters(name).readSeq, this.#board.head());
    this.#board.park(name, since, true);
  }

  async #dispatch(
    name: string,
    text: string,
    undeliveredSeqs?: readonly number[],
  ): Promise<boolean> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return false;
    live.dispatching = true;
    live.turn += 1;
    live.done = false;
    live.reply = null;
    live.nudgedSeq = 0;
    live.injected = [];
    live.injectRefused = false;
    live.lastActivityAt = Date.now();
    this.#roster.setLiveState(name, "working");
    const signal = started();
    let accepted = false;
    const onPromptFailure = (error: unknown): void => {
      signal.resolve();
      const undelivered =
        !accepted && undeliveredSeqs !== undefined && undeliveredSeqs.length > 0
          ? ` (undelivered: ${undeliveredSeqs.map((seq) => `#${seq}`).join(", ")})`
          : "";
      this.#track(
        this.#failWorker(name, promptFailure(`${detail(error)}${undelivered}`)).catch(
          (err: unknown) => this.#reportHandlerFailure(name, err),
        ),
      );
    };
    try {
      try {
        live.session
          .prompt(text, {
            expandPromptTemplates: false,
            preflightResult: () => {
              accepted = true;
              signal.resolve();
            },
          })
          .catch(onPromptFailure);
      } catch (error) {
        onPromptFailure(error);
      }
      await signal.promise;
      return accepted;
    } finally {
      live.dispatching = false;
    }
  }

  /** The first prompt of a worker. It stays unread until the session accepts it. */
  async #dispatchBrief(
    name: string,
    workspace: WorkspaceRecord,
    brief: Pick<BoardPost, "seq" | "member" | "text">,
  ): Promise<boolean> {
    const identity = `You are "${name}" (spawner: ${brief.member}, workspace: ${workspace.mode} ${workspace.path}).`;
    const accepted = await this.#dispatch(
      name,
      `${identity}\n#${brief.seq} ${brief.member}: ${brief.text}`,
      [brief.seq],
    );
    if (accepted) {
      this.#board.advanceReadSeq(name, brief.seq);
      this.#markBriefAccepted(name);
    }
    return accepted;
  }

  #markBriefAccepted(name: string): void {
    const live = this.#live.get(name);
    if (live === undefined || !live.unbriefed) return;
    live.unbriefed = false;
    this.#track(
      this.#roster.update(name, { unbriefedSeq: null }).then(
        () => undefined,
        () => {
          const current = this.#live.get(name);
          if (current !== undefined) current.unbriefed = true;
        },
      ),
    );
  }

  async #flushWakes(name: string): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    if (live.failing || live.dispatching || live.session.isStreaming) return;
    if (live.pending.length === 0) return;
    this.#dropRead(name, live);
    if (live.pending.length === 0) {
      // Every queued post was read during the turn, so no turn starts and the member parks again.
      live.watching = false;
      this.#roster.setLiveState(name, "waiting");
      this.#autoPark(name);
      return;
    }
    const posts = live.pending.splice(0, live.pending.length);
    live.heldBelowCursor.clear();
    const omitted = live.omitted;
    live.omitted = 0;
    const wake = formatWake(posts, omitted, (kept) => this.#board.expandForDelivery(name, kept));
    const accepted = await this.#dispatch(
      name,
      wake.content,
      wake.posts.map((post) => post.seq),
    );
    if (accepted) this.#commitWake(name, posts, omitted);
  }

  async #failWorker(name: string, failure: TurnFailure): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed || live.failing) return;
    live.failing = true;
    const wasWatching = live.watching;
    live.watching = false;
    this.#requeueInjected(live);
    try {
      await live.session.abort().catch(() => undefined);
      await live.session.waitForIdle().catch(() => undefined);
      if (live.disposed) return;
      // A non-retryable failure (out of quota or balance included) is one the runtime already
      // gave up on inside the turn; stop instead of holding the slot and flushing queued
      // mentions into another failing turn.
      if (!failure.retryable && (await this.#stopWorker(name, live, failure.message, wasWatching)))
        return;
      this.#roster.setLiveState(name, "waiting");
      await this.#report(name, `worker "${name}" failed and is waiting: ${failure.message}`);
    } finally {
      live.failing = false;
    }
    await this.#flushWakes(name);
    const after = this.#live.get(name);
    if (
      after !== undefined &&
      !after.disposed &&
      !after.dispatching &&
      !after.session.isStreaming &&
      after.pending.length === 0
    ) {
      this.#autoPark(name);
    }
  }

  /**
   * Persists `stopped` (before disposing, as hibernation does), closes the session, and reports
   * once to the spawner. Queued mentions are parked at the first pending post so the next
   * mention revives the worker and delivers them with it. Returns false when the roster write
   * fails, leaving the caller to fall back to the `waiting` path with the session still live.
   */
  async #stopWorker(
    name: string,
    live: LiveWorker,
    message: string,
    wasWatching: boolean,
  ): Promise<boolean> {
    // Posts the worker already read during the failing turn must not pull the park point
    // behind them; only still-undelivered queued posts count.
    this.#dropRead(name, live);
    const park = this.#board.parkState(name);
    const { readSeq } = this.#board.counters(name);
    const firstPending = live.pending.reduce(
      (lowest, post) => Math.min(lowest, post.seq),
      Number.POSITIVE_INFINITY,
    );
    const parkedOn =
      live.pending.length > 0
        ? Math.min(firstPending - 1, park?.since ?? Number.POSITIVE_INFINITY)
        : (park?.since ?? Math.max(readSeq, this.#board.head()));
    const parkedMode: ParkedMode =
      park === undefined
        ? wasWatching
          ? "anything"
          : "mentions"
        : park.mentionsOnly
          ? "mentions"
          : "anything";
    // Registered like a hibernation so a wake landing mid-stop awaits the close instead of
    // reopening the session underneath it.
    let releaseStop!: (stopped: boolean) => void;
    const stopping = new Promise<boolean>((resolve) => {
      releaseStop = resolve;
    });
    this.#hibernating.set(name, stopping);
    try {
      // Parked before the close so a mention landing during it is routed to this stop's park
      // and delivered with the next mention that revives the worker.
      if (!(await this.#persistStoppedAndClose(name, live, parkedOn, parkedMode, true, "before")))
        return false;
      // A kill that landed during the stop owns the final state; its report would be spurious.
      if (this.#roster.get(name)?.status !== "stopped") return true;
      await this.#report(
        name,
        `worker "${name}" failed and stopped: ${message}; switching its model keeps it stopped until mentioned`,
      ).catch(() => undefined);
      return true;
    } finally {
      if (this.#hibernating.get(name) === stopping) this.#hibernating.delete(name);
      releaseStop(true);
    }
  }

  /**
   * Persists `stopped` before disposing, so a failed roster write never leaves a live row
   * without a session, then closes the session. Shared by hibernation and the non-retryable
   * stop above. `parkTiming` differs per caller: `"before"` (the failure stop) parks before
   * the close so mentions landing during it route to the new park; `"after"` (hibernation of
   * a worker that held no park) parks after the close only into a still-unparked subscription,
   * so it never clobbers a `from`-scoped park or re-parks a park a wake consumed during the
   * close; `"none"` (hibernation of an already-parked worker) leaves the subscription as is.
   * Returns false when the roster write fails.
   */
  async #persistStoppedAndClose(
    name: string,
    live: LiveWorker,
    parkedOn: number,
    parkedMode: ParkedMode,
    abort: boolean,
    parkTiming: "before" | "after" | "none",
  ): Promise<boolean> {
    try {
      await this.#roster.update(name, { status: "stopped", parkedOn, parkedMode });
    } catch {
      return false;
    }
    const park = (onlyIfUnparked: boolean): void => {
      if (this.#roster.get(name)?.status !== "stopped") return;
      if (onlyIfUnparked && this.#board.isParked(name)) return;
      this.#board.park(name, parkedOn, parkedMode === "mentions");
    };
    if (parkTiming === "before") park(false);
    await this.#beginClose(name, live, { abort });
    if (parkTiming === "after") park(true);
    return true;
  }

  /** The spawner, or the coordinator once the spawner is killed. */
  #reportTarget(name: string): string {
    const member = this.#roster.get(name);
    const spawner = member?.spawner ?? null;
    return spawner === null || this.#roster.get(spawner)?.status === "killed"
      ? COORDINATOR
      : spawner;
  }

  async #report(name: string, text: string): Promise<void> {
    const target = this.#reportTarget(name);
    await this.#board.postMessage({ member: name, text: `@${target} ${text}`, mentions: [target] });
  }

  #reportHandlerFailure(name: string, error: unknown): Promise<void> {
    return this.#report(
      name,
      `worker "${name}" left a session event's writes unwritten: ${detail(error)}`,
    ).catch(() => undefined);
  }

  async #canWriteRoster(): Promise<boolean> {
    return !this.#closed || (await exists(this.#options.swarmDir));
  }

  #cacheRootFor(name: string): string | null {
    const seen = new Set<string>();
    let member = this.#roster.get(name);
    while (member !== undefined && !seen.has(member.name)) {
      seen.add(member.name);
      const root = member.workspaceRecord?.repoRoot;
      if (root !== null && root !== undefined) return root;
      if (member.spawner === null) return null;
      member = this.#roster.get(member.spawner);
    }
    return null;
  }

  #workspaceDependents(container: string, exclude: string): string[] {
    return this.#roster
      .members()
      .filter(
        (member) =>
          member.name !== exclude &&
          (member.status !== "killed" ||
            this.#hibernating.has(member.name) ||
            this.#closing.has(member.name)) &&
          member.workspaceRecord !== null &&
          isInside(container, member.workspaceRecord.path),
      )
      .map((member) => member.name);
  }

  /** Cleans managed workspaces whose killed owner waited only on living/inheriting dependents. */
  async #cleanupPendingWorkspaces(): Promise<void> {
    for (const member of this.#roster.members()) {
      const record = member.workspaceRecord;
      if (
        member.status !== "killed" ||
        record === null ||
        !record.managed ||
        !record.cleanupPending ||
        this.#starting.has(member.name) ||
        this.#reserved.has(member.name) ||
        this.#hibernating.has(member.name) ||
        this.#closing.has(member.name)
      ) {
        continue;
      }
      if (this.#workspaceDependents(record.path, member.name).length > 0) continue;
      const cleaned = await this.#workspace.cleanup(member.name, record);
      if (cleaned.status !== "cleanup_pending") {
        await this.#roster
          .update(member.name, { workspaceRecord: { ...record, cleanupPending: false } })
          .catch(() => undefined);
      }
    }
  }

  #armPark(member: string, posts: readonly BoardPost[], mentionsOnly?: boolean): void {
    const since = posts.reduce((highest, post) => Math.max(highest, post.seq), 0);
    const mode = mentionsOnly ?? this.#roster.get(member)?.parkedMode !== "anything";
    const armed = this.#board.arm(member, since, mode);
    if (armed.status === "unread") void this.wake(member, armed.posts, armed.omitted, mode);
  }

  async #revive(name: string, posts: readonly BoardPost[]): Promise<string | null> {
    if (this.#closed) return null;
    const handed = posts.map((post) => post.seq);
    const last = this.#revivals.get(name);
    if (last !== undefined && !last.done) {
      for (const seq of handed) last.witnesses.add(seq);
      await last.outcome;
      return null;
    }
    const member = this.#roster.get(name);
    if (member === undefined || member.status !== "stopped") return null;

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

  async #revivalWarnings(seq: number): Promise<string[]> {
    const triggered: Revival[] = [];
    for (const revival of this.#revivals.values()) {
      if (revival.trigger === seq || revival.witnesses.has(seq)) {
        triggered.push(revival);
      }
    }
    const warnings: string[] = [];
    for (const revival of triggered) {
      const warning = await revival.outcome;
      if (warning !== null) warnings.push(warning);
      revival.witnesses.delete(seq);
      if (revival.trigger === seq) revival.trigger = 0;
    }
    for (const [name, revival] of this.#revivals) {
      if (revival.done && revival.trigger === 0 && revival.witnesses.size === 0) {
        this.#revivals.delete(name);
      }
    }
    return warnings;
  }

  async #reopen(name: string, member: RosterMember): Promise<string | null> {
    try {
      if (member.sessionFile === null) {
        throw new Error(`member "${name}" has no session file to reopen`);
      }
      const missing = !(await exists(member.sessionFile));
      // Pi writes the file only once there is a conversation, so a worker whose brief was never
      // accepted has none: it alone may start over, and is handed the brief again.
      const post =
        member.unbriefedSeq === undefined ? undefined : this.#board.post(member.unbriefedSeq);
      const unread =
        post?.text.startsWith(`@${name} `) === true
          ? { ...post, text: post.text.slice(name.length + 2) }
          : undefined;
      if (missing && unread === undefined) {
        throw new Error(`session file "${member.sessionFile}" is missing`);
      }
      if (member.model === null) throw new Error(`member "${name}" has no model to reopen`);
      const record = member.workspaceRecord;
      if (record === null) throw new Error(`member "${name}" has no workspace record`);
      if (!(await exists(record.path))) throw new Error(`workspace "${record.path}" is missing`);
      const resolved = await this.#resolveModel(member.model);
      const limit = this.#options.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
      let liveNow = liveWorkerCount(this.#roster.members()) + this.#reserved.size;
      if (this.#closed || this.#roster.get(name)?.status !== "stopped") return null;
      if (liveNow >= limit) {
        await this.reclaimSlots(liveNow - limit + 1, new Set([name]));
        if (this.#closed || this.#roster.get(name)?.status !== "stopped") return null;
        liveNow = liveWorkerCount(this.#roster.members()) + this.#reserved.size;
      }
      // No await between this budget check and the reservation below.
      if (liveNow >= limit) {
        const reason = `${liveNow} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`;
        return this.#announceFailedRevival(
          name,
          `worker "${name}" was not revived: ${reason}`,
          `@${name} was not revived and is still stopped: ${reason}`,
        );
      }

      this.#reserved.add(name);
      try {
        const fresh = missing && unread !== undefined;
        const session = fresh
          ? await resolved.open({
              cwd: record.path,
              repoRoot: this.#cacheRootFor(name),
              model: resolved.model,
              worker: { name },
            })
          : await resolved.reopen({
              cwd: record.path,
              repoRoot: this.#cacheRootFor(name),
              model: resolved.model,
              worker: { name },
              sessionFile: member.sessionFile,
            });

        // Kill-safe check: if member was killed or runtime closed during reopen, dispose immediately.
        if (this.#closed || this.#roster.get(name)?.status !== "stopped") {
          await abortQuietly(session);
          await disposeQuietly(session);
          return null;
        }

        const live: LiveWorker = {
          session,
          unsubscribe: () => undefined,
          pending: [],
          heldBelowCursor: new Set(),
          omitted: 0,
          nudgedSeq: 0,
          watching: false,
          failure: null,
          dispatching: false,
          unbriefed: member.unbriefedSeq !== undefined,
          failing: false,
          disposed: false,
          switching: false,
          done: false,
          turn: 0,
          acp: resolved.acp,
          acpSteer: resolved.acpSteer,
          reply: null,
          lastActivityAt: Date.now(),
          injected: [],
          injectRefused: false,
        };
        this.#live.set(name, live);
        let killedDuringRevive = false;
        try {
          live.unsubscribe = this.#observe(name, session);
          await this.#roster.update(name, {
            status: "active",
            liveState: "working",
            sessionFile: session.sessionFile ?? member.sessionFile,
            parkedOn: null,
            parkedMode: null,
          });
          if (live.disposed || this.#roster.get(name)?.status === "killed") {
            killedDuringRevive = true;
            throw new Error(`member "${name}" was killed while reviving`);
          }
        } catch (error) {
          if (!live.disposed) {
            await this.#beginClose(name, live);
          } else if (live.closing !== undefined) {
            await live.closing;
          }
          if (killedDuringRevive) return null;
          throw error;
        }
      } finally {
        this.#reserved.delete(name);
      }
      // Outside the reservation: the row is active now, and holding both would count it twice.
      if (unread !== undefined) await this.#dispatchBrief(name, record, unread);
      return null;
    } catch (error) {
      // After shutdown the board may be closed and the swarm directory removed: post nothing.
      if (this.#closed || this.#roster.get(name)?.status === "killed") return null;
      const reason = `could not be revived and is still stopped: ${detail(error)}`;
      return this.#announceFailedRevival(name, `worker "${name}" ${reason}`, `@${name} ${reason}`);
    }
  }

  async #announceFailedRevival(name: string, notice: string, warning: string): Promise<string> {
    try {
      await this.#report(name, notice);
      return warning;
    } catch (error) {
      return `${warning}; the board notice could not be posted: ${detail(error)}`;
    }
  }

  #isHibernateEligible(name: string, exclude?: ReadonlySet<string>): boolean {
    if (name === COORDINATOR || isMonitorName(name)) return false;
    if (exclude?.has(name) || this.#hibernating.has(name) || this.#spawning.has(name)) return false;
    const member = this.#roster.get(name);
    if (
      member === undefined ||
      member.status !== "active" ||
      member.state !== "waiting" ||
      member.sessionFile === null
    ) {
      return false;
    }
    const live = this.#live.get(name);
    return (
      live !== undefined &&
      !live.disposed &&
      !live.switching &&
      live.done &&
      !live.dispatching &&
      !live.failing &&
      !live.unbriefed &&
      live.spawnChecks !== true &&
      !live.session.isStreaming &&
      live.pending.length === 0
    );
  }

  #hibernateCandidates(exclude?: ReadonlySet<string>): string[] {
    const candidates: { name: string; lastActivityAt: number }[] = [];
    for (const [name, live] of this.#live) {
      if (!this.#isHibernateEligible(name, exclude)) continue;
      candidates.push({ name, lastActivityAt: live.lastActivityAt });
    }
    candidates.sort((left, right) => left.lastActivityAt - right.lastActivityAt);
    return candidates.map((entry) => entry.name);
  }

  #hibernateOne(name: string, exclude?: ReadonlySet<string>): Promise<boolean> {
    if (this.#closed || !this.#isHibernateEligible(name, exclude)) return Promise.resolve(false);
    const run = this.#doHibernate(name, exclude).finally(() => {
      if (this.#hibernating.get(name) === run) this.#hibernating.delete(name);
    });
    this.#hibernating.set(name, run);
    this.#track(
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  async #doHibernate(name: string, exclude?: ReadonlySet<string>): Promise<boolean> {
    const sessionFile = this.#roster.get(name)?.sessionFile ?? null;
    const parkBefore = this.#board.parkState(name);
    if (sessionFile === null || !(await exists(sessionFile))) return false;
    if (this.#closed) return false;
    // If a wake consumed the worker's park during the disk probe, keep it live for that wake.
    if (parkBefore !== undefined && !this.#board.isParked(name)) return false;
    // Re-check eligibility synchronously after the disk probe before persisting stopped.
    const member = this.#roster.get(name);
    const live = this.#live.get(name);
    if (
      member === undefined ||
      member.status !== "active" ||
      member.state !== "waiting" ||
      member.sessionFile !== sessionFile ||
      live === undefined ||
      live.disposed ||
      live.switching ||
      !live.done ||
      live.dispatching ||
      live.failing ||
      live.unbriefed ||
      live.spawnChecks === true ||
      live.session.isStreaming ||
      live.pending.length > 0 ||
      exclude?.has(name) ||
      this.#spawning.has(name)
    ) {
      return false;
    }

    const park = this.#board.parkState(name) ?? parkBefore;
    const { readSeq } = this.#board.counters(name);
    const parkedOn = park?.since ?? Math.max(readSeq, this.#board.head());
    const parkedMode: ParkedMode =
      park === undefined ? "mentions" : park.mentionsOnly ? "mentions" : "anything";
    // `#wake` and `switchModel` await `#hibernating` so nothing dispatches mid-write, and the
    // close is awaited while it still holds this name, so a kill or wake never removes the
    // workspace or reopens the session before the old close ends. The park lands after the
    // close, completing even when disposing fails.
    return await this.#persistStoppedAndClose(
      name,
      live,
      parkedOn,
      parkedMode,
      false,
      park === undefined ? "after" : "none",
    );
  }
}
