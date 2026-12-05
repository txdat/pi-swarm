import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { BoardPost, BoardStore } from "../board/board-store.ts";
import type { WorkspaceManager } from "../workspace/workspace-manager.ts";
import type { RosterStore } from "./roster.ts";
import type { ResourceLoaderCache, WorkerModel, WorkerSessionConfig } from "./worker-session.ts";
import type { WorkerRuntimeOptions } from "./worker-types.ts";

export const MAIN_CHANNEL = "main";
export const COORDINATOR = "coordinator";

export const detail = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface LiveWorker {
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
export interface Revival {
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

/**
 * The mutable state one runtime owns: the live sessions, the revivals in flight, the revive slots
 * reserved but not yet recorded, the closed flag, and the session handlers still running. It lives
 * in one object rather than on `WorkerRuntime` so every runtime module works on the same instance,
 * and the runtime's constructor is its only creator.
 */
export class RuntimeState {
  readonly live = new Map<string, LiveWorker>();
  /**
   * The last revival of each member. An unsettled one is shared by every mention that arrives while
   * it runs, so two mentions that arrive together open one session; a settled one is kept only for
   * the receipt of the post that triggered it to collect its warning, and the next mention of that
   * member replaces it.
   */
  readonly revivals = new Map<string, Revival>();
  /** Reopens that passed the cap check but have not yet written their `working` row. */
  readonly reserved = new Set<string>();
  /** Set by `shutdown`; no wake, revive, or spawn may start a session after teardown began. */
  closed = false;
  /**
   * The session event handlers still running. A handler's own writes outlive the event that started
   * them — a settle's `waiting` row lands after the session reported itself idle — so teardown waits
   * for them instead of letting a write race the close of the swarm directory.
   */
  readonly handlers = new Set<Promise<void>>();
}

/**
 * The live session behind one member, or `undefined` once it is gone. `isLive`, `sessionFile`, and
 * `liveTranscript` all read the live map through here, so no two callers can disagree about whether
 * a member is live.
 */
export function liveSession(state: RuntimeState, name: string): LiveWorker | undefined {
  const live = state.live.get(name);
  return live === undefined || live.disposed ? undefined : live;
}

/**
 * What a runtime module needs from the runtime it belongs to: the wiring Pi supplied, the state this
 * runtime mutates, and the four operations that reach a member's session or the board across a
 * module boundary. `WorkerRuntime` is its only implementation, and `worker-runtime.ts` composes the
 * modules over it, so no module here depends on the class that assembles them.
 */
export interface RuntimeCore {
  readonly options: WorkerRuntimeOptions;
  readonly roster: RosterStore;
  readonly board: BoardStore;
  readonly workspace: WorkspaceManager;
  /** The settings every worker session this runtime opens shares. */
  readonly sessions: WorkerSessionConfig;
  /** The one discovery scan per `(cwd, agentDir)` every worker of this runtime shares. */
  readonly resources: ResourceLoaderCache;
  readonly state: RuntimeState;
  /** Resolve a `"provider/id"` reference to the model its sessions run on. */
  resolveModel(ref: string): WorkerModel;
  /** Hand `text` to a live member's session as one turn, and wait only until it is accepted. */
  dispatch(name: string, text: string): Promise<void>;
  /** Post a problem with `name` for the member that can act on it. */
  report(name: string, text: string): Promise<void>;
  /** Subscribe to one session's events, keeping the handler for teardown to wait on. */
  observe(name: string, session: AgentSession): () => void;
}
