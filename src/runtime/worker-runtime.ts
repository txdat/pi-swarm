import path from "node:path";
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
} from "../board/board-store.ts";
import {
  type CleanupResult,
  exists,
  type WorkspaceManager,
  type WorkspaceMode,
  type WorkspaceRecord,
} from "../workspace/workspace-manager.ts";
import { clipText, isMonitorName } from "./names.ts";
import type { ParkedMode, RosterMember, RosterPatch, RosterState, RosterStore } from "./roster.ts";
import {
  type BaseResourceLoaderFactory,
  parseModelRef,
  ResourceLoaderCache,
  reopenWorkerSession,
  type SessionFactory,
  startWorkerSession,
  type WorkerContextFiles,
  type WorkerExtensions,
  type WorkerModel,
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

interface LiveWorker {
  session: AgentSession;
  unsubscribe: () => void;
  pending: BoardPost[];
  /** Spawn-window seqs below the brief: accepting the brief moves the cursor past them unread. */
  heldBelowCursor: Set<number>;
  omitted: number;
  /** The current turns were started by an anything-mode park. */
  watching: boolean;
  failure: string | null;
  dispatching: boolean;
  /** The roster's `unbriefedSeq`, known before the write that records it lands. */
  unbriefed: boolean;
  failing: boolean;
  disposed: boolean;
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
  readonly #sessions: Omit<WorkerSessionConfig, "modelRuntime">;
  readonly #resources: ResourceLoaderCache;
  readonly #live = new Map<string, LiveWorker>();
  readonly #revivals = new Map<string, Revival>();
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
  ): Promise<{ seq: number; mentions: string[]; warnings: string[] }> {
    if (this.#closed) throw new Error("the swarm is shutting down");
    this.#assertActiveCaller(caller);
    const receipt = await this.#board.postMessage({
      member: caller,
      text,
      allowed: () => (this.#closed ? "the swarm is shutting down" : this.#inactiveReason(caller)),
    });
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

    const { model, sessions } = await this.#resolveModel(input.model);
    if (this.#closed) throw new Error("the swarm is shutting down and cannot spawn a worker");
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
    const liveNow = liveWorkerCount(this.#roster.members()) + this.#reserved.size;
    if (liveNow >= limit) {
      throw new Error(
        `cannot add 1 worker: ${liveNow} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`,
      );
    }
    this.#reserved.add(input.name);
    this.#starting.add(input.name);

    let workspaceRecord: WorkspaceRecord;
    let workspaceWarnings: string[];
    let session: AgentSession;
    try {
      try {
        await this.#roster.add({
          name: input.name,
          spawner: input.caller,
          model: input.model,
          spawnSeq: spawnStartSeq,
        });
      } finally {
        this.#reserved.delete(input.name);
      }

      // Recorded before it exists, so a quit or crash mid-spawn leaves nothing untracked. A kill
      // that already landed keeps the removal pending.
      let recorded = false;
      const recordWorkspace = (record: WorkspaceRecord) => {
        recorded = true;
        if (this.#closed) throw new Error("the swarm is shutting down");
        const killed = this.#roster.get(input.name)?.status === "killed";
        return this.#roster.update(input.name, {
          workspaceRecord: { ...record, cleanupPending: killed },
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
        // Written now if the directory already existed, which `prepare` does not announce in advance,
        // or if a kill landed while it was being created and so marks it for removal.
        const killed = this.#roster.get(input.name)?.status === "killed";
        if (workspaceRecord.managed && (!recorded || killed)) {
          await recordWorkspace(workspaceRecord);
        }
        // Opening a session costs the shutdown's grace period: a shutdown since prepare skips it.
        if (this.#closed) throw new Error("the swarm is shutting down");
        if (this.#roster.get(input.name)?.status === "killed") {
          throw new Error(`worker "${clipText(input.name)}" was killed while starting`);
        }
        session = await startWorkerSession(sessions, {
          cwd: workspaceRecord.path,
          repoRoot: this.#cacheRootFor(input.name),
          model,
          worker: { name: input.name },
          forkFrom: input.forkFrom,
        });
      } catch (error) {
        const cleaned = await this.#workspace.cleanup(input.name, workspaceRecord);
        if (cleaned.status === "cleanup_pending") {
          if (await this.#canWriteRoster()) {
            await this.#roster
              .update(input.name, {
                status: "killed",
                workspaceRecord: { ...workspaceRecord, cleanupPending: true },
              })
              .catch(() => undefined);
          }
        } else {
          const current = this.#roster.get(input.name);
          if (await this.#canWriteRoster()) {
            if (current?.status === "killed") {
              if (current.workspaceRecord?.cleanupPending === true) {
                await this.#roster
                  .update(input.name, {
                    workspaceRecord: { ...workspaceRecord, cleanupPending: false },
                  })
                  .catch(() => undefined);
              }
            } else {
              await this.#roster.remove(input.name).catch(() => undefined);
            }
          }
        }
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
      watching: false,
      failure: null,
      dispatching: false,
      unbriefed: false,
      failing: false,
      disposed: false,
      spawnChecks: true,
    };
    live.unsubscribe = this.#observe(input.name, session);
    this.#live.set(input.name, live);

    let abandoned = false;
    const abandon = async (): Promise<never> => {
      abandoned = true;
      if (!live.disposed) {
        live.disposed = true;
        live.unsubscribe();
        if (this.#live.get(input.name) === live) this.#live.delete(input.name);
        await session.abort().catch(() => undefined);
        session.dispose();
      }
      const cleanup = await this.#workspace.cleanup(input.name, workspaceRecord);
      const current = this.#roster.get(input.name);
      const canWrite = await this.#canWriteRoster();
      if (cleanup.status === "cleanup_pending") {
        if (canWrite) {
          await this.#roster
            .update(input.name, {
              ...(this.#closed ? { status: "killed" as const } : {}),
              workspaceRecord: { ...workspaceRecord, cleanupPending: true },
            })
            .catch(() => undefined);
        }
      } else if (this.#closed && current !== undefined && current.status !== "killed") {
        if (canWrite) await this.#roster.remove(input.name).catch(() => undefined);
      } else if (current?.workspaceRecord?.cleanupPending === true && canWrite) {
        await this.#roster
          .update(input.name, { workspaceRecord: { ...workspaceRecord, cleanupPending: false } })
          .catch(() => undefined);
      }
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
        ...(workspaceRecord.managed ? {} : { workspaceRecord }),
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
      if (!abandoned) {
        this.#board.unregisterWait(input.name);
        if (!live.disposed) {
          live.disposed = true;
          live.unsubscribe();
          if (this.#live.get(input.name) === live) this.#live.delete(input.name);
          await session.abort().catch(() => undefined);
          session.dispose();
        }
        const cleanup = await this.#workspace.cleanup(input.name, workspaceRecord);
        if (await this.#canWriteRoster()) {
          if (cleanup.status === "cleanup_pending") {
            await this.#roster
              .update(input.name, {
                status: "killed",
                workspaceRecord: { ...workspaceRecord, cleanupPending: true },
              })
              .catch(() => undefined);
          } else {
            const current = this.#roster.get(input.name);
            if (current?.status === "killed") {
              if (current.workspaceRecord?.cleanupPending === true) {
                await this.#roster
                  .update(input.name, {
                    workspaceRecord: { ...workspaceRecord, cleanupPending: false },
                  })
                  .catch(() => undefined);
              }
            } else {
              await this.#roster.remove(input.name).catch(() => undefined);
            }
          }
        }
      }
      throw error;
    } finally {
      // Released only here: until the spawn settles it may still remove this name's workspace and
      // row, so a replacement must not exist yet.
      this.#starting.delete(input.name);
    }
  }

  async kill(name: string): Promise<KilledWorker> {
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
    if (live !== undefined) {
      live.disposed = true;
      live.unsubscribe();
      this.#live.delete(name);
      await live.session.abort().catch(() => undefined);
      live.session.dispose();
    }

    // The intent to delete is durable before anything is deleted.
    const patch: RosterPatch = { status: "killed", parkedOn: null, parkedMode: null };
    if (record?.managed) patch.workspaceRecord = { ...record, cleanupPending: true };
    await this.#roster.update(name, patch);
    // Listed only now: until the row was killed, an in-flight add could still land a helper.
    const orphans = this.#roster
      .members()
      .filter((helper) => helper.spawner === name && helper.status !== "killed")
      .map((helper) => helper.name);

    // A revival still opening a session in the workspace disposes it once it sees the kill; the
    // workspace is removed only after that, never under a session being created.
    const revival = this.#revivals.get(name);
    if (revival !== undefined && !revival.done) await revival.outcome.catch(() => undefined);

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
      }
    }

    if (member.status === "stopped") {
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

    const previousModel = live.session.model;
    try {
      await live.session.setModel(model);
      // A kill of the target or of the caller may have landed while the model was being set.
      if (live.disposed || this.#roster.get(name)?.status !== "active") {
        throw new Error(`member "${clipText(name)}" was killed while its model was being switched`);
      }
      this.#assertActiveCaller(caller);
      // Only an explicit suffix overrides the level Pi's `setModel` picks.
      if (thinkingLevel !== undefined) live.session.setThinkingLevel(thinkingLevel);
    } catch (error) {
      // `setModel` itself applies a default thinking level before returning; if that or the
      // explicit suffix throws, restore the previous model so the live and roster models agree.
      const current = live.session.model;
      if (
        !live.disposed &&
        previousModel !== undefined &&
        (current?.provider !== previousModel.provider || current?.id !== previousModel.id)
      ) {
        await live.session.setModel(previousModel).catch(() => undefined);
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
    const live = this.#live.get(member);
    const reviving = live === undefined || live.disposed;
    const holdsPark = reviving && this.#roster.get(member)?.status === "stopped";
    if (holdsPark) this.#armPark(member, posts, mentionsOnly);
    if (reviving) await this.#revive(member, posts);

    const target = this.#live.get(member);
    if (target === undefined || target.disposed) {
      if (this.#roster.get(member)?.status === "stopped")
        this.#armPark(member, posts, mentionsOnly);
      return;
    }
    this.#board.unregisterWait(member);
    if (mentionsOnly === false) target.watching = true;
    target.pending.push(...posts);
    if (omitted > 0) target.omitted += omitted;
    this.#track(
      this.#flushWakes(member).catch((error: unknown) =>
        this.#failWorker(member, detail(error)).catch((err: unknown) =>
          this.#reportHandlerFailure(member, err),
        ),
      ),
    );
  }

  async dispose(): Promise<void> {
    for (const [name, live] of [...this.#live]) {
      live.disposed = true;
      live.unsubscribe();
      this.#live.delete(name);
      await live.session.abort().catch(() => undefined);
      live.session.dispose();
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
    const live = [...this.#live.values()];
    this.#live.clear();
    const aborts: Promise<void>[] = [];
    for (const worker of live) {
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
      for (const worker of live) worker.session.dispose();
      await Promise.race([this.#settleHandlers(), deadline]);
    } finally {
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
   * Resolves `provider/id[:<thinking>]`, creating the model runtime on the first call that needs
   * one. An explicit thinking level overrides `workerThinkingLevel` for the session it opens.
   */
  async #resolveModel(ref: string): Promise<{
    model: WorkerModel;
    thinkingLevel?: WorkerThinkingLevel;
    sessions: WorkerSessionConfig;
  }> {
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash === ref.length - 1) {
      throw new Error(`model "${clipText(ref)}" must be "provider/id"`);
    }
    const modelRuntime = this.#options.modelRuntime ?? (await defaultModelRuntime(this.#agentDir));
    const parsed = parseModelRef(ref, (provider, id) => modelRuntime.getModel(provider, id));
    if (parsed === undefined) throw new Error(`unknown model "${clipText(ref)}"`);
    const sessions: WorkerSessionConfig = { ...this.#sessions, modelRuntime };
    if (parsed.thinkingLevel !== undefined) sessions.workerThinkingLevel = parsed.thinkingLevel;
    return { ...parsed, sessions };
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

  #observe(name: string, session: AgentSession): () => void {
    return session.subscribe((event) => {
      this.#track(
        this.#onEvent(name, event).catch((error: unknown) =>
          this.#reportHandlerFailure(name, error),
        ),
      );
    });
  }

  async #onEvent(name: string, event: AgentSessionEvent): Promise<void> {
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
      if (last?.role === "assistant" && last.stopReason === "error" && !event.willRetry) {
        const live = this.#live.get(name);
        if (live !== undefined && !live.disposed) {
          live.failure = last.errorMessage ?? "the turn failed";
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
      await this.#failWorker(name, failure);
      return;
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

  /** Drops queued posts the member already read, e.g. with `read_board` during its turn. */
  #dropRead(name: string, live: LiveWorker): void {
    const { readSeq } = this.#board.counters(name);
    live.pending = live.pending.filter(
      (post) => post.seq > readSeq || live.heldBelowCursor.has(post.seq),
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
        this.#failWorker(name, `${detail(error)}${undelivered}`).catch((err: unknown) =>
          this.#reportHandlerFailure(name, err),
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
    if (accepted) {
      const highest = posts.reduce((max, post) => Math.max(max, post.seq), 0);
      if (highest > 0) this.#board.advanceReadSeq(name, highest);
    }
  }

  async #failWorker(name: string, message: string): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed || live.failing) return;
    live.failing = true;
    live.watching = false;
    try {
      await live.session.abort().catch(() => undefined);
      await live.session.waitForIdle().catch(() => undefined);
      if (live.disposed) return;
      this.#roster.setLiveState(name, "waiting");
      await this.#report(name, `worker "${name}" failed and is waiting: ${message}`);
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

  async #report(name: string, text: string): Promise<void> {
    const member = this.#roster.get(name);
    const spawner = member?.spawner ?? null;
    const target =
      spawner === null || this.#roster.get(spawner)?.status === "killed" ? COORDINATOR : spawner;
    await this.#board.postMessage({ member: name, text: `@${target} ${text}` });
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
          member.status !== "killed" &&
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
        this.#reserved.has(member.name)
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
        missing && post?.text.startsWith(`@${name} `) === true
          ? { ...post, text: post.text.slice(name.length + 2) }
          : undefined;
      if (missing && unread === undefined) {
        throw new Error(`session file "${member.sessionFile}" is missing`);
      }
      if (member.model === null) throw new Error(`member "${name}" has no model to reopen`);
      const record = member.workspaceRecord;
      if (record === null) throw new Error(`member "${name}" has no workspace record`);
      if (!(await exists(record.path))) throw new Error(`workspace "${record.path}" is missing`);
      const { model, sessions } = await this.#resolveModel(member.model);
      // No await between this budget check and the reservation below.
      const limit = this.#options.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
      const liveNow = liveWorkerCount(this.#roster.members()) + this.#reserved.size;
      if (this.#closed || this.#roster.get(name)?.status !== "stopped") return null;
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
        const session = await reopenWorkerSession(sessions, {
          cwd: record.path,
          repoRoot: this.#cacheRootFor(name),
          model,
          worker: { name },
          sessionFile: member.sessionFile,
        });

        // Kill-safe check: if member was killed or runtime closed during reopen, dispose immediately.
        if (this.#closed || this.#roster.get(name)?.status !== "stopped") {
          await session.abort().catch(() => undefined);
          session.dispose();
          return null;
        }

        const live: LiveWorker = {
          session,
          unsubscribe: () => undefined,
          pending: [],
          heldBelowCursor: new Set(),
          omitted: 0,
          watching: false,
          failure: null,
          dispatching: false,
          unbriefed: member.unbriefedSeq !== undefined,
          failing: false,
          disposed: false,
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
          live.disposed = true;
          live.unsubscribe();
          if (this.#live.get(name) === live) this.#live.delete(name);
          await session.abort().catch(() => undefined);
          session.dispose();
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
}
