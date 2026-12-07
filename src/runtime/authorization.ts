import { isMonitorName } from "./names.ts";
import type { RosterMember } from "./roster.ts";

export type SwarmAction = "add" | "status" | "models" | "model" | "kill" | "title";

export interface AuthorizationRequest {
  action: SwarmAction;
  caller: RosterMember;
  /** The member a `model` or `kill` targets; omitted means the caller itself. */
  target?: RosterMember;
  /** The name an `add` would spawn. */
  spawnName?: string;
  maxDepth?: number;
}

export type AuthorizationDecision = { allowed: true } | { allowed: false; reason: string };

export const DEFAULT_MAX_DEPTH = 2;

const ALLOW: AuthorizationDecision = { allowed: true };
const deny = (reason: string): AuthorizationDecision => ({ allowed: false, reason });

/**
 * Helper-authorization matrix: the coordinator may act on any member; workers may read status/models,
 * spawn helpers up to maxDepth (never monitors), switch models on self or own helpers, and kill
 * own helpers only.
 */
export const authorize = (request: AuthorizationRequest): AuthorizationDecision => {
  const { action, caller, target } = request;
  if (caller.name === "coordinator") return ALLOW;
  // A tool call still in flight when its caller is killed must not keep changing the swarm.
  if (caller.status !== "active" && (action === "add" || action === "kill" || action === "model")) {
    return deny(`member "${caller.name}" is ${caller.status} and may not run "${action}"`);
  }

  switch (action) {
    case "status":
    case "models":
      return ALLOW;
    case "add": {
      if (request.spawnName !== undefined && isMonitorName(request.spawnName)) {
        return deny(
          `worker "${caller.name}" may not spawn "${request.spawnName}": only the coordinator spawns a monitor`,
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
      if (target === undefined || target.name === caller.name || target.spawner === caller.name) {
        return ALLOW;
      }
      return deny(
        `worker "${caller.name}" may not switch the model of "${target.name}": only itself or helpers it added`,
      );
    }
    case "kill": {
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
