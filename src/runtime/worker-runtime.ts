import path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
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
import { DEFAULT_MAX_LIVE_WORKERS, liveWorkerCount } from "./live-workers.ts";
import type { RosterMember, RosterPatch, RosterState, RosterStore } from "./roster.ts";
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
  /** The live workers one swarm may hold at once, including a revival; defaults to 8. */
  maxLiveWorkers?: number;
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
  /** The session file a forked worker continues; absent for a worker that starts its own session. */
  forkFrom?: string;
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
 * The member facts a worker's role block states. A helper has to know who spawned it to report back,
 * and every worker has to know the channels it can see and the tree it may edit, none of which its
 * tools reveal.
 */
export interface WorkerPromptContext {
  name: string;
  role: MemberRole;
  channels: readonly string[];
  spawner: string | null;
  workspace: { mode: WorkspaceMode; path: string };
}

/**
 * The role block appended to every worker session's system prompt: the name the board tools post
 * as, the role it acts in, who spawned it, the channels it is subscribed to, its workspace, and the
 * one rule that keeps a worker's turn from ending silently.
 */
export function workerSystemPrompt(context: WorkerPromptContext): string {
  const { name, role, workspace } = context;
  // A member added without channels is on the default channel, which is where its posts land.
  const channels = (context.channels.length === 0 ? [MAIN_CHANNEL] : context.channels).join(", ");
  return `<swarm_worker>
You are "${name}", a ${role} in a pi-swarm. Your board tools act as "${name}".
Your spawner is "${context.spawner ?? "unknown"}"; report completion and blockers to it with post_message.
You are subscribed to channels: ${channels}.
Your workspace is "${workspace.mode}" at ${workspace.path}.
Call swarm_wait to park until a post mentions you instead of ending a turn that has no work left;
a wake arrives as a board post. Use post_message and read_board to coordinate with the swarm.
</swarm_worker>`;
}

/**
 * Settle a forked leaf. A fork inherits the source branch exactly as it stood, which can leave the
 * source's trailing assistant turn holding tool calls whose results never committed — the in-flight
 * `swarm(add, fork=...)` call is one. Every provider rejects a request whose branch ends on an
 * unanswered call, so each unresolved call gets a synthetic error result before the fork's first
 * request. Returns the ids that were settled.
 */
export const settleForkedLeaf = (manager: SessionManager): string[] => {
  const branch = manager.getBranch();
  const answered = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "toolResult") {
      answered.add(entry.message.toolCallId);
    }
  }
  const trailing = [...branch].reverse().find((entry) => entry.type === "message");
  if (trailing?.type !== "message" || trailing.message.role !== "assistant") return [];

  const settled: string[] = [];
  for (const block of trailing.message.content) {
    if (block.type !== "toolCall" || answered.has(block.id)) continue;
    const result: ToolResultMessage = {
      role: "toolResult",
      toolCallId: block.id,
      toolName: block.name,
      content: [
        { type: "text", text: `The ${block.name} call was cut off by the fork and has no result.` },
      ],
      isError: true,
      timestamp: Date.now(),
    };
    manager.appendMessage(result);
    settled.push(block.id);
  }
  return settled;
};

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
  /** One reopen per stopped member, so two mentions that arrive together share one session. */
  #reviving = new Map<string, Promise<void>>();
  /** Reopens that passed the cap check but have not yet written their `working` row. */
  #reserved = new Set<string>();
  /** Set by `shutdown`; no wake, revive, or spawn may start a session after teardown began. */
  #closed = false;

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

  /**
   * The session file a member's conversation lives in: the live session's own file, else the file
   * the roster persisted for a member that was stopped. `undefined` when no file exists, as under
   * `--no-session` or before a session's first message.
   */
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

  sessionFile(name: string): string | undefined {
    const live = this.#live.get(name);
    if (live !== undefined && !live.disposed) return live.session.sessionFile;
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
    if (this.#closed) throw new SwarmError("the swarm is shutting down and cannot spawn a worker");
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
      session = await this.#createWorkerSession(
        workspaceRecord.path,
        model,
        this.#sessionManager(workspaceRecord.path, input.forkFrom),
        {
          name: input.name,
          role: input.role,
          channels: input.channels,
          spawner: input.caller,
          workspace: { mode: workspaceRecord.mode, path: workspaceRecord.path },
        },
      );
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
      briefSeq: receipt.seq,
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
    // A resumed worker is no longer parked: the notice below is what it was waiting for.
    const updated = await this.roster.update(name, {
      model: ref,
      ...(member.state === "waiting" ? { parkedOn: null } : {}),
    });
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
    if (live === undefined || live.disposed) await this.#revive(member);
    const target = this.#live.get(member);
    if (target === undefined || target.disposed) {
      // The board drops a waiter before this handler runs, so a stopped member would never hear the
      // next mention if nothing re-armed it. The posts it could not take are dropped with it; the
      // notice the failed revival posts is what tells its spawner, and only a fresh mention retries.
      if (this.roster.get(member)?.state === "stopped") {
        const since = posts.reduce((highest, post) => Math.max(highest, post.seq), 0);
        const armed = this.board.wait({ member, since, mentionsOnly: true });
        // A mention that landed while the revival was running is unread at `since`; hand it over so
        // the member hears it instead of the board leaving the member with no subscription.
        if (armed.status === "unread") void this.wake(member, armed.posts);
      }
      return;
    }
    target.pending.push(...posts);
    void this.roster
      .update(member, { parkedOn: null } satisfies RosterPatch)
      .catch(() => undefined);
    void this.#flushWakes(member);
  }

  /**
   * Reopen a `stopped` member's persisted session so the posts waiting for it have a session again.
   * A member that cannot be reopened stays stopped and the member responsible for it is told, so a
   * mention never disappears silently; its board subscription is re-armed so a later mention retries
   * the revival instead of finding nobody subscribed. Concurrent mentions share the one reopen.
   */
  async #revive(name: string): Promise<void> {
    if (this.#closed) return;
    const inFlight = this.#reviving.get(name);
    if (inFlight !== undefined) {
      await inFlight;
      return;
    }
    const member = this.roster.get(name);
    if (member === undefined || member.state !== "stopped") return;

    const run = this.#reopen(name, member);
    this.#reviving.set(name, run);
    try {
      await run;
    } finally {
      this.#reviving.delete(name);
    }
  }

  async #reopen(name: string, member: RosterMember): Promise<void> {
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
        await this.#report(
          name,
          `worker "${name}" was not revived: ${liveNow} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`,
        );
        return;
      }
      const cwd = member.workspaceRecord?.path ?? this.options.coordinatorCwd;
      // The reservation outlives session creation: the roster row is what every other capacity
      // check reads, so the slot stays taken until that row says `working`.
      this.#reserved.add(name);
      try {
        const session = await this.#createWorkerSession(
          cwd,
          model,
          SessionManager.open(member.sessionFile, this.sessionDir, cwd),
          {
            name,
            role: member.role,
            channels: member.channels,
            spawner: member.spawner,
            workspace: { mode: member.workspaceRecord?.mode ?? "inherit", path: cwd },
          },
        );
        const live: LiveWorker = {
          session,
          unsubscribe: () => undefined,
          pending: [],
          failure: null,
          dispatching: false,
          failing: false,
          disposed: false,
        };
        this.#live.set(name, live);
        try {
          live.unsubscribe = session.subscribe((event) => {
            void this.#onEvent(name, event);
          });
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
    } catch (error) {
      await this.#report(
        name,
        `worker "${name}" could not be revived and is still stopped: ${detail(error)}`,
      );
    }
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

  /**
   * Tear the whole pool down for a Pi session that is ending: abort every live session, wait for
   * them together against one deadline, then dispose them whether or not they settled, and persist
   * every surviving member as `stopped` so the next `session_start` restores them. `parkedOn` is
   * kept, because that is the point the restored member re-parks at. A session that hangs its abort
   * is force-disposed at the deadline; Pi exit must never wait on it.
   */
  async shutdown(timeoutMs: number): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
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
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    for (const worker of live) worker.session.dispose();
    for (const member of this.roster.members()) {
      if (member.role === "coordinator" || member.state === "killed") continue;
      // The session is ending and the board is about to close, so a failed write has nowhere to be
      // reported; losing one `stopped` marker only means the next start re-marks the row.
      await this.roster.update(member.name, { state: "stopped" }).catch(() => undefined);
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

  /**
   * The session file a new worker writes to: its own, or the fork of `forkFrom` with its trailing
   * leaf settled before the first request.
   */
  #sessionManager(cwd: string, forkFrom: string | undefined): SessionManager {
    if (forkFrom === undefined) return SessionManager.create(cwd, this.sessionDir);
    const forked = SessionManager.forkFrom(forkFrom, cwd, this.sessionDir);
    settleForkedLeaf(forked);
    return forked;
  }

  async #createWorkerSession(
    cwd: string,
    model: NonNullable<ReturnType<ModelRuntime["getModel"]>>,
    sessionManager: SessionManager,
    worker: WorkerPromptContext,
  ): Promise<AgentSession> {
    const settingsManager = SettingsManager.create(cwd, this.agentDir);
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager,
      noExtensions: this.options.workerExtensions === "none",
      appendSystemPromptOverride: (base) => [...base, workerSystemPrompt(worker)],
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
      customTools: this.options.customTools?.(worker.name) ?? [],
    };
    // Loading the loader and creating the session are what re-enters this package in a worker's
    // own cwd; both run inside the guard so the package's factory can short-circuit there.
    const result = await runInWorkerSpawnContext(async () => {
      await resourceLoader.reload();
      return this.createSession({ name: worker.name, options });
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
      await this.#report(name, `worker "${name}" failed and is waiting: ${message}`);
    } finally {
      live.failing = false;
    }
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
