import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ModelRuntime, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BoardStore } from "../board/board-store.ts";
import type {
  WorkspaceManager,
  WorkspaceMode,
  WorkspaceRecord,
} from "../workspace/workspace-manager.ts";
import type { MemberRole, RosterStore } from "./roster.ts";
import type {
  BaseResourceLoaderFactory,
  SessionFactory,
  WorkerExtensions,
  WorkerToolFactory,
} from "./worker-session.ts";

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
  role: MemberRole;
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
