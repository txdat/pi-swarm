import type { MemberRole } from "../board/board-store.ts";
import { SwarmError } from "./errors.ts";
import type { RosterMember } from "./roster.ts";

export type SwarmAction = "add" | "status" | "models" | "model" | "kill" | "title";

export interface AuthorizationRequest {
  action: SwarmAction;
  caller: RosterMember;
  /** The member a `model` or `kill` targets; omitted means the caller itself. */
  target?: RosterMember;
  /** The role an `add` would spawn. */
  spawnRole?: MemberRole;
  maxDepth?: number;
}

export type AuthorizationDecision = { allowed: true } | { allowed: false; reason: string };

export const DEFAULT_MAX_DEPTH = 2;

/** The helper-authorization matrix: coordinator on any member, worker on itself and its helpers. */
export const authorize = (_request: AuthorizationRequest): AuthorizationDecision => {
  throw new SwarmError("not implemented");
};
