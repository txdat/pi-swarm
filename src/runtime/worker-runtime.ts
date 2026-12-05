import path from "node:path";
import { type AgentSession, getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  BoardPost,
  ReadBoardInput,
  ReadBoardResult,
  WaitResult,
} from "../board/board-store.ts";
import { SwarmError } from "./errors.ts";
import type { RosterState } from "./roster.ts";
import { type LiveWorker, liveSession, type RuntimeCore, RuntimeState } from "./worker-core.ts";
import {
  disposeWorkers,
  killWorker,
  retryPendingCleanup,
  shutdownWorkers,
} from "./worker-lifecycle.ts";
import { revivalWarnings } from "./worker-revival.ts";
import {
  ResourceLoaderCache,
  type WorkerModel,
  type WorkerSessionConfig,
} from "./worker-session.ts";
import { spawnWorker } from "./worker-spawn.ts";
import {
  dispatch as dispatchTurn,
  observe as observeSession,
  report as reportToBoard,
} from "./worker-turn.ts";
import type {
  KilledWorker,
  LiveTranscript,
  SpawnedWorker,
  SpawnWorkerInput,
  WorkerRuntimeOptions,
} from "./worker-types.ts";
import { wake as wakeMember } from "./worker-wake.ts";

export type { SessionFactory, SessionRequest, WorkerToolFactory } from "./worker-session.ts";

export type {
  KilledWorker,
  LiveTranscript,
  SpawnBriefOrder,
  SpawnedWorker,
  SpawnWorkerInput,
  WorkerRuntimeOptions,
} from "./worker-types.ts";

/**
 * The live sessions behind roster members: it spawns a worker through the real Pi SDK, dispatches
 * its brief and wakeups, parks it when a turn settles, recovers a failed turn, and tears it down.
 * Authorization and name rules belong to `SwarmOrchestrator`, which is the only caller.
 *
 * This class is the facade the rest of the extension talks to, and the wiring the swarm supplies.
 * The work itself lives in the modules beside it, each over the one `RuntimeCore` this class
 * implements: `worker-spawn.ts` (spawn and its rollback), `worker-wake.ts` (deliver, park, flush),
 * `worker-revival.ts` (reopen a stopped member), `worker-turn.ts` (dispatch and session events),
 * `worker-idle.ts` (the idle suspension), and `worker-lifecycle.ts` (kill, dispose, shutdown).
 */
export class WorkerRuntime {
  readonly #core: RuntimeCore;

  private constructor(options: WorkerRuntimeOptions, modelRuntime: ModelRuntime, agentDir: string) {
    const resources = new ResourceLoaderCache();
    const sessions: WorkerSessionConfig = {
      agentDir,
      modelRuntime,
      sessionDir: options.sessionDir ?? path.join(options.swarmDir, "sessions"),
      thinkingLevel: options.thinkingLevel,
      workerExtensions: options.workerExtensions,
      customTools: options.customTools,
      createSession: options.createSession,
      createBaseLoader: options.createBaseLoader,
      resourceCache: resources,
    };
    this.#core = {
      options,
      roster: options.roster,
      board: options.board,
      workspace: options.workspace,
      sessions,
      resources,
      state: new RuntimeState(),
      resolveModel: (ref) => this.#resolveModel(ref),
      dispatch: (name, text) => this.#dispatch(name, text),
      report: (name, text) => this.#report(name, text),
      observe: (name, session) => this.#observe(name, session),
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
   * `liveTranscript` all read the live map through `liveSession`, so no two callers can disagree
   * about whether a member is live.
   */
  #liveSession(name: string): LiveWorker | undefined {
    return liveSession(this.#core.state, name);
  }

  /**
   * Deliver a synthetic prompt to a monitor that is parked and idle. Returns `false` when the
   * member cannot take one now: a worker or a monitor in any state but `waiting` is never prompted,
   * and a monitor whose turn is streaming, dispatching, or holding queued board wakes is left alone
   * so a tick never races or merges into a real wake. Two ticks that overlap for the same reason
   * cannot prompt one monitor twice.
   */
  async tickMonitor(name: string, text: string): Promise<boolean> {
    const core = this.#core;
    if (core.state.closed) return false;
    const entry = core.state.live.get(name);
    if (entry === undefined || entry.disposed) return false;
    if (
      entry.dispatching ||
      entry.failing ||
      entry.session.isStreaming ||
      entry.pending.length > 0
    ) {
      return false;
    }
    const member = core.roster.get(name);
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
    return this.#core.roster.get(name)?.sessionFile ?? undefined;
  }

  /**
   * Post to the board and wait for any revival this post's own seq started. A mention that revives a
   * `stopped` member reopens its session after the post is durable, so the reopen's outcome reaches
   * this receipt instead of being lost with the board's synchronous wake.
   */
  async post(
    caller: string,
    text: string,
    channel?: string,
  ): Promise<{ seq: number; mentions: string[]; warnings: string[] }> {
    const receipt = await this.#core.board.postMessage({
      member: caller,
      text,
      ...(channel === undefined ? {} : { channel }),
    });
    // A revival a mention starts runs after its post is durable, so the board's synchronous wake
    // cannot carry the outcome, and the reopen is awaited here instead: this receipt is the one
    // caller that waits for the reopen its own seq triggered, and no other post's receipt waits
    // with it.
    const warnings = await revivalWarnings(this.#core, receipt.seq);
    receipt.warnings.push(...warnings);
    return receipt;
  }

  read(caller: string, input: Omit<ReadBoardInput, "member">): ReadBoardResult {
    return this.#core.board.readBoard({ ...input, member: caller });
  }

  async wait(caller: string, since: number, mentionsOnly?: boolean): Promise<WaitResult> {
    // The board is the park's only owner: it records the subscription here and a status row reports
    // it from that subscription, so a park costs no `roster.json` write.
    return this.#core.board.wait({
      member: caller,
      since,
      ...(mentionsOnly === undefined ? {} : { mentionsOnly }),
    });
  }

  /** Spawn a worker; `spawnWorker` owns the rollback that leaves a failed spawn no trace. */
  async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
    return spawnWorker(this.#core, input);
  }

  /** Tear one member down; see `killWorker`. */
  async kill(name: string): Promise<KilledWorker> {
    return killWorker(this.#core, name);
  }

  /** Retry the workspace removal a `kill` left outstanding; see `retryPendingCleanup`. */
  async retryPendingCleanup(): Promise<void> {
    return retryPendingCleanup(this.#core);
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
    const { board, roster, state } = this.#core;
    const model = this.#resolveModel(ref);
    const live = state.live.get(name);
    if (live === undefined || live.disposed) {
      throw new SwarmError(`member "${name}" has no live session to switch`);
    }
    const member = roster.get(name);
    if (member === undefined) throw new SwarmError(`unknown member "${name}"`);
    // The session's own switch is the one that can refuse the model (missing credentials), so it
    // runs before the roster records a model the member is not actually running.
    await live.session.setModel(model);
    // A resumed worker is no longer parked: the notice below is what it was waiting for. The board
    // owns the park, so the drop is a board operation — dropping it keeps a status row from
    // reporting a park the member no longer holds, and the post observer is what reaches a live
    // member that holds none.
    if (member.state === "waiting") board.unregisterWait(name);
    const updated = await roster.update(name, { model: ref });
    if (member.state !== "waiting") return { model: ref, state: updated.state };
    await this.#dispatch(
      name,
      `"${caller}" switched your model to "${ref}". Continue your unfinished work.`,
    );
    return { model: ref, state: "working" };
  }

  /** The `BoardStore` wake handler: hand a member's posts to `wake`. */
  async wake(member: string, posts: readonly BoardPost[]): Promise<void> {
    return wakeMember(this.#core, member, posts);
  }

  async dispose(): Promise<void> {
    return disposeWorkers(this.#core);
  }

  /** Tear the whole pool down for a Pi session that is ending; see `shutdownWorkers`. */
  async shutdown(timeoutMs: number): Promise<void> {
    return shutdownWorkers(this.#core, timeoutMs);
  }

  #resolveModel(ref: string): WorkerModel {
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash === ref.length - 1) {
      throw new SwarmError(`model "${ref}" must be "provider/id"`);
    }
    const model = this.#core.sessions.modelRuntime.getModel(
      ref.slice(0, slash),
      ref.slice(slash + 1),
    );
    if (model === undefined) throw new SwarmError(`unknown model "${ref}"`);
    return model;
  }

  #dispatch(name: string, text: string): Promise<void> {
    return dispatchTurn(this.#core, name, text);
  }

  #report(name: string, text: string): Promise<void> {
    return reportToBoard(this.#core, name, text);
  }

  #observe(name: string, session: AgentSession): () => void {
    return observeSession(this.#core, name, session);
  }
}
