import type { MemberRole } from "../board/board-store.ts";
import { SwarmError } from "./errors.ts";
import type { RosterState } from "./roster.ts";

export interface ModelRef {
  provider: string;
  id: string;
}

export interface SwarmOrchestratorOptions {
  swarmDir: string;
  /** The models `model` validates against, from `ctx.modelRegistry.getAvailable()`. */
  availableModels(): readonly ModelRef[];
  /** Every model known to the registry, listed by the `all` variant of `models`. */
  allModels?(): readonly ModelRef[];
  maxDepth?: number;
  coordinatorModel?: string | null;
}

export interface SwarmStatusRow {
  name: string;
  role: MemberRole;
  state: RosterState;
  model: string | null;
  channels: string[];
  spawner: string | null;
  depth: number;
  parkedOn: number | null;
  readSeq: number;
  lastPostSeq: number;
}

export interface SwarmStatus {
  title: string | null;
  members: SwarmStatusRow[];
  killedCount: number;
}

export interface SwarmModels {
  all: boolean;
  current: string | null;
  models: string[];
}

export interface SwarmTitle {
  title: string;
}

/** The `swarm` actions that do not spawn or kill: `status`, `models`, and `title`. */
export class SwarmOrchestrator {
  static async open(_options: SwarmOrchestratorOptions): Promise<SwarmOrchestrator> {
    throw new SwarmError("not implemented");
  }

  async status(_caller: string): Promise<SwarmStatus> {
    throw new SwarmError("not implemented");
  }

  async models(_caller: string, _options?: { all?: boolean }): Promise<SwarmModels> {
    throw new SwarmError("not implemented");
  }

  async title(_caller: string, _title: string): Promise<SwarmTitle> {
    throw new SwarmError("not implemented");
  }
}
