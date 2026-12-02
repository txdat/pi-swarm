import path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  BoardPost,
  BoardStore,
  MemberRole,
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
import type { RosterPatch, RosterStore } from "./roster.ts";
import { runInWorkerSpawnContext } from "./spawn-context.ts";

export interface SessionRequest {
  name: string;
  options: CreateAgentSessionOptions;
}

/** Creates a worker's session; the default calls the real `createAgentSession`. */
export type SessionFactory = (request: SessionRequest) => Promise<CreateAgentSessionResult>;

/** The worker-bound tools one session receives. */
export type WorkerToolFactory = (workerName: string) => ToolDefinition[];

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
   * `"load"` loads the host's other extensions in a worker session and relies on the spawn guard to
   * exclude `pi-swarm`; `"none"` passes `noExtensions: true` and loads none of them.
   */
  workerExtensions?: "load" | "none";
  thinkingLevel?: ThinkingLevel;
  customTools?: WorkerToolFactory;
  createSession?: SessionFactory;
}

export interface SpawnWorkerInput {
  caller: string;
  name: string;
  brief: string;
  model: string;
  workspace: WorkspaceMode;
  channels: readonly string[];
  role: MemberRole;
}

export interface SpawnedWorker {
  name: string;
  state: "working";
  model: string;
  channels: string[];
  sessionFile: string | null;
  workspaceRecord: WorkspaceRecord;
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
 * The role block appended to every worker session's system prompt: the name the board tools post
 * as, and the one rule that keeps a worker's turn from ending silently.
 */
export function workerSystemPrompt(name: string): string {
  return `<swarm_worker>
You are "${name}", a worker in a pi-swarm. Your board tools act as "${name}".
Call swarm_wait to park until a post mentions you instead of ending a turn that has no work left;
a wake arrives as a board post. Use post_message and read_board to coordinate with the swarm.
</swarm_worker>`;
}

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
  private readonly modelRuntime: ModelRuntime;
  private readonly agentDir: string;
  private readonly sessionDir: string;
  private readonly createSession: SessionFactory;
  #live = new Map<string, LiveWorker>();

  private constructor(options: WorkerRuntimeOptions, modelRuntime: ModelRuntime, agentDir: string) {
    this.options = options;
    this.roster = options.roster;
    this.board = options.board;
    this.workspace = options.workspace;
    this.modelRuntime = modelRuntime;
    this.agentDir = agentDir;
    this.sessionDir = options.sessionDir ?? path.join(options.swarmDir, "sessions");
    this.createSession =
      options.createSession ?? ((request) => createAgentSession(request.options));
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
    const live = this.#live.get(name);
    return live !== undefined && !live.disposed;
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
    await this.roster
      .update(caller, { lastPostSeq: receipt.seq } satisfies RosterPatch)
      .catch(() => undefined);
    return receipt;
  }

  read(caller: string, input: Omit<ReadBoardInput, "member">): ReadBoardResult {
    const result = this.board.readBoard({ ...input, member: caller });
    if (result.kind === "posts" && result.posts.length > 0) {
      const highest = Math.max(...result.posts.map((post) => post.seq));
      void this.roster
        .update(caller, { readSeq: highest } satisfies RosterPatch)
        .catch(() => undefined);
    }
    return result;
  }

  async wait(caller: string, since: number, mentionsOnly?: boolean): Promise<WaitResult> {
    const result = this.board.wait({
      member: caller,
      since,
      ...(mentionsOnly === undefined ? {} : { mentionsOnly }),
    });
    if (result.status === "parked") {
      await this.roster
        .update(caller, { parkedOn: since } satisfies RosterPatch)
        .catch(() => undefined);
    }
    return result;
  }

  /**
   * Spawn a worker. Every step up to the brief is rollback-safe: a workspace or session failure
   * removes the tentative roster row and the workspace this call created, so a failed spawn is
   * indistinguishable from one that never happened, and the board brief is appended only once the
   * session exists and is durable before the brief is dispatched.
   */
  async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
    const model = this.#resolveModel(input.model);
    await this.roster.add({
      name: input.name,
      role: input.role,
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
      session = await this.#createWorkerSession(input.name, workspaceRecord.path, model);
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
    };
    live.unsubscribe = session.subscribe((event) => {
      void this.#onEvent(input.name, event);
    });
    this.#live.set(input.name, live);

    await this.roster.update(input.name, {
      state: "working",
      sessionFile: session.sessionFile ?? null,
      workspaceRecord,
    });

    const channel = input.channels[0] ?? MAIN_CHANNEL;
    const receipt = await this.board.postMessage({
      member: input.caller,
      text: `@${input.name} ${input.brief}`.trimEnd(),
      channel,
    });
    await this.roster
      .update(input.caller, { lastPostSeq: receipt.seq } satisfies RosterPatch)
      .catch(() => undefined);

    await this.#dispatch(input.name, input.brief);

    return {
      name: input.name,
      state: "working",
      model: input.model,
      channels: [...input.channels],
      sessionFile: session.sessionFile ?? null,
      workspaceRecord,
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

    const patch: RosterPatch = { state: "killed", parkedOn: null };
    if (workspace.status === "cleanup_pending" && member.workspaceRecord !== null) {
      patch.workspaceRecord = { ...member.workspaceRecord, cleanupPending: true };
    }
    await this.roster.update(name, patch);

    return { name, workspace: { status: workspace.status } };
  }

  /** The `BoardStore` wake handler: queue the posts and hand them to the session when it can take them. */
  wake(member: string, posts: readonly BoardPost[]): void {
    const live = this.#live.get(member);
    if (live === undefined || live.disposed) return;
    live.pending.push(...posts);
    void this.roster
      .update(member, { parkedOn: null } satisfies RosterPatch)
      .catch(() => undefined);
    void this.#flushWakes(member);
  }

  async dispose(): Promise<void> {
    for (const [name, live] of [...this.#live]) {
      live.disposed = true;
      live.unsubscribe();
      this.#live.delete(name);
      await live.session.abort().catch(() => undefined);
      live.session.dispose();
    }
  }

  #resolveModel(ref: string): NonNullable<ReturnType<ModelRuntime["getModel"]>> {
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash === ref.length - 1) {
      throw new SwarmError(`model "${ref}" must be "provider/id"`);
    }
    const model = this.modelRuntime.getModel(ref.slice(0, slash), ref.slice(slash + 1));
    if (model === undefined) throw new SwarmError(`unknown model "${ref}"`);
    return model;
  }

  async #createWorkerSession(
    name: string,
    cwd: string,
    model: NonNullable<ReturnType<ModelRuntime["getModel"]>>,
  ): Promise<AgentSession> {
    const settingsManager = SettingsManager.create(cwd, this.agentDir);
    const sessionManager = SessionManager.create(cwd, this.sessionDir);
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager,
      noExtensions: this.options.workerExtensions === "none",
      appendSystemPromptOverride: (base) => [...base, workerSystemPrompt(name)],
    });
    const options: CreateAgentSessionOptions = {
      cwd,
      agentDir: this.agentDir,
      model,
      ...(this.options.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: this.options.thinkingLevel }),
      modelRuntime: this.modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
      customTools: this.options.customTools?.(name) ?? [],
    };
    // Loading the loader and creating the session are what re-enters this package in a worker's
    // own cwd; both run inside the guard so the package's factory can short-circuit there.
    const result = await runInWorkerSpawnContext(async () => {
      await resourceLoader.reload();
      return this.createSession({ name, options });
    });
    return result.session;
  }

  /**
   * Dispatch one turn. The spawn resolves once the run is accepted (its `preflightResult`) rather
   * than when the whole turn finishes, so a slow model never holds the spawn open; a prompt that
   * never starts is a failed turn, not a failed spawn.
   */
  async #dispatch(name: string, text: string): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    live.dispatching = true;
    await this.roster.update(name, { state: "working" });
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

  async #flushWakes(name: string): Promise<void> {
    const live = this.#live.get(name);
    if (live === undefined || live.disposed) return;
    if (live.dispatching || live.session.isStreaming) return;
    if (live.pending.length === 0) return;
    const posts = live.pending.splice(0, live.pending.length);
    await this.#dispatch(name, posts.map(wakeText).join("\n"));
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
      await this.roster.update(name, { state: "waiting", parkedOn: null });
      const member = this.roster.get(name);
      const spawner = member?.spawner ?? null;
      // A killed spawner can no longer act, so its own spawner (the coordinator at depth 1) is the
      // surviving member that can switch the model or otherwise recover.
      const target =
        spawner === null || this.roster.get(spawner)?.state === "killed" ? COORDINATOR : spawner;
      await this.board.postMessage({
        member: name,
        text: `@${target} worker "${name}" failed and is waiting: ${message}`,
        channel: member?.channels[0] ?? MAIN_CHANNEL,
      });
    } finally {
      live.failing = false;
    }
  }
}
