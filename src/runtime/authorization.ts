import { isMonitorName } from "./names.ts";
import type { RosterMember } from "./roster.ts";

export type SwarmAction = "add" | "status" | "models" | "model" | "kill" | "title";

export interface AuthorizationRequest {
  action: SwarmAction;
  caller: RosterMember;
  /** The member a `model` or `kill` targets; omitted means the caller itself. */
  target?: RosterMember;
  /** The name an `add` would give the member, whose role the name decides. */
  spawnName?: string;
  maxDepth?: number;
}

export type AuthorizationDecision = { allowed: true } | { allowed: false; reason: string };

export const DEFAULT_MAX_DEPTH = 2;

const ALLOW: AuthorizationDecision = { allowed: true };
const deny = (reason: string): AuthorizationDecision => ({ allowed: false, reason });

/**
 * The helper-authorization matrix: the coordinator may act on any member, everyone else may read
 * the roster and touch only itself and the helpers it added. A monitor's extra `CT-1` power is
 * read visibility, so it gets exactly a worker's decisions here. The caller's role, depth, and
 * spawner come from the persisted roster, never from the request's own claim, and an `add` is
 * judged on the name it would give the member.
 */
export const authorize = (request: AuthorizationRequest): AuthorizationDecision => {
  const { action, caller, target } = request;
  // The coordinator is the record holding the role, so seeding one under another name cannot
  // promote a member and no worker can pass for it by name.
  if (caller.role === "coordinator") return ALLOW;

  switch (action) {
    case "status":
    case "models":
      return ALLOW;
    case "add": {
      // The name is the authorization input, never a claimed role: a monitor is the member named
      // `monitor` or `monitor-<N>`, so the decision is taken on each name the batch would produce.
      const spawnName = request.spawnName ?? "";
      if (isMonitorName(spawnName)) {
        return deny(
          `worker "${caller.name}" may not spawn monitor "${spawnName}": only the coordinator spawns a monitor`,
        );
      }
      const maxDepth = request.maxDepth ?? DEFAULT_MAX_DEPTH;
      const depth = caller.depth + 1;
      if (depth > maxDepth) {
        return deny(
          `worker "${caller.name}" may not spawn a helper at depth ${depth}: maxDepth is ${maxDepth}`,
        );
      }
      return ALLOW;
    }
    case "model": {
      if (target === undefined || target.name === caller.name) return ALLOW;
      if (target.spawner === caller.name) return ALLOW;
      return deny(
        `worker "${caller.name}" may not switch the model of "${target.name}": only itself or helpers it added`,
      );
    }
    case "kill": {
      // Killing never returns a helper: a worker may kill only the helpers it added, and the
      // spawner survives because kill touches one member.
      if (target === undefined) {
        return deny(
          `worker "${caller.name}" may not kill without a member name: only helpers it added`,
        );
      }
      if (target.name === caller.name) {
        return deny(`worker "${caller.name}" may not kill itself: only helpers it added`);
      }
      if (target.spawner === caller.name) return ALLOW;
      return deny(`worker "${caller.name}" may not kill "${target.name}": only helpers it added`);
    }
    case "title":
      return deny(`worker "${caller.name}" may not set the swarm title`);
  }
  return deny(`worker "${caller.name}" may not run action "${action}"`);
};
