import type { MemberRole } from "../board/board-store.ts";
import type { WorkspaceRecord } from "../workspace/workspace-manager.ts";
import { SwarmError } from "./errors.ts";

/** A member's lifecycle state; `spawning` exists only before its session does. */
export type RosterState = "spawning" | "working" | "waiting" | "stopped" | "killed";

export interface RosterMember {
  name: string;
  role: MemberRole;
  state: RosterState;
  model: string | null;
  channels: string[];
  spawner: string | null;
  depth: number;
  sessionFile: string | null;
  workspaceRecord: WorkspaceRecord | null;
  readSeq: number;
  lastPostSeq: number;
  parkedOn: number | null;
}

/** The member fields `update` may change; identity, role, spawner, and depth are fixed at `add`. */
export interface RosterPatch {
  state?: RosterState;
  model?: string | null;
  channels?: readonly string[];
  sessionFile?: string | null;
  workspaceRecord?: WorkspaceRecord | null;
  readSeq?: number;
  lastPostSeq?: number;
  parkedOn?: number | null;
}

export interface AddMemberInput {
  name: string;
  role?: MemberRole;
  spawner: string;
  model?: string | null;
  channels?: readonly string[];
}

export interface RosterStoreOptions {
  swarmDir: string;
  coordinatorModel?: string | null;
}

/** The swarm roster persisted as `<swarmDir>/roster.json`, the only writer of member state. */
export class RosterStore {
  static async open(_options: RosterStoreOptions): Promise<RosterStore> {
    throw new SwarmError("not implemented");
  }

  get title(): string | null {
    throw new SwarmError("not implemented");
  }

  members(): readonly RosterMember[] {
    throw new SwarmError("not implemented");
  }

  get(_name: string): RosterMember | undefined {
    throw new SwarmError("not implemented");
  }

  killedCount(): number {
    throw new SwarmError("not implemented");
  }

  async add(_input: AddMemberInput): Promise<RosterMember> {
    throw new SwarmError("not implemented");
  }

  async update(_name: string, _patch: RosterPatch): Promise<RosterMember> {
    throw new SwarmError("not implemented");
  }

  async remove(_name: string): Promise<void> {
    throw new SwarmError("not implemented");
  }

  async setTitle(_title: string): Promise<string> {
    throw new SwarmError("not implemented");
  }
}
