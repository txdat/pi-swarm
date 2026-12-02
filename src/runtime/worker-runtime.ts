import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  AgentSession,
  CreateAgentSessionOptions,
  CreateAgentSessionResult,
  ModelRuntime,
  ToolDefinition,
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
  WorkspaceManager,
  WorkspaceMode,
  WorkspaceRecord,
} from "../workspace/workspace-manager.ts";
import { SwarmError } from "./errors.ts";
import type { RosterStore } from "./roster.ts";

export interface SessionRequest {
  name: string;
  options: CreateAgentSessionOptions;
}

/** Creates a worker's session; the default calls the real `createAgentSession`. */
export interface SessionFactory {
  (request: SessionRequest): Promise<CreateAgentSessionResult>;
}

/** The worker-bound tools one session receives. */
export interface WorkerToolFactory {
  (workerName: string): ToolDefinition[];
}

export interface WorkerRuntimeOptions {
  swarmDir: string;
  coordinatorCwd: string;
  roster: RosterStore;
  board: BoardStore;
  workspace: WorkspaceManager;
  modelRuntime?: ModelRuntime;
  agentDir?: string;
  sessionDir?: string;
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

export class WorkerRuntime {
  static async open(_options: WorkerRuntimeOptions): Promise<WorkerRuntime> {
    throw new Error("WorkerRuntime is not implemented");
  }

  async spawn(_input: SpawnWorkerInput): Promise<SpawnedWorker> {
    throw new SwarmError("spawning a worker is not implemented");
  }

  async kill(_name: string): Promise<KilledWorker> {
    throw new SwarmError("killing a worker is not implemented");
  }

  wake(_member: string, _posts: readonly BoardPost[]): void {
    throw new SwarmError("waking a worker is not implemented");
  }

  isLive(_name: string): boolean {
    throw new Error("WorkerRuntime is not implemented");
  }

  async post(
    _caller: string,
    _text: string,
    _channel?: string,
  ): Promise<{ seq: number; mentions: string[]; warnings: string[] }> {
    throw new SwarmError("posting is not implemented");
  }

  read(_caller: string, _input: ReadBoardInput): ReadBoardResult {
    throw new SwarmError("reading the board is not implemented");
  }

  async wait(_caller: string, _since: number, _mentionsOnly?: boolean): Promise<WaitResult> {
    throw new SwarmError("waiting on the board is not implemented");
  }

  async dispose(): Promise<void> {
    throw new Error("disposing the runtime is not implemented");
  }
}

export function workerSystemPrompt(_name: string): string {
  throw new Error("the worker role prompt is not implemented");
}

export type { AgentSession };
