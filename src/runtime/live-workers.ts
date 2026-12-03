import type { RosterMember, RosterState } from "./roster.ts";

/** The live workers a swarm may hold when no cap is configured. */
export const DEFAULT_MAX_LIVE_WORKERS = 8;

/** The roster states that hold, or are about to hold, an in-process worker session. */
export const LIVE_WORKER_STATES: ReadonlySet<RosterState> = new Set([
  "spawning",
  "working",
  "waiting",
]);

/**
 * How many worker slots the roster holds. `spawning`, `working`, and `waiting` rows own a session;
 * a `stopped` row holds none until a mention revives it and a `killed` row was disposed. The
 * coordinator is the host's own session and never occupies a worker slot.
 */
export const liveWorkerCount = (members: Iterable<RosterMember>): number => {
  let live = 0;
  for (const member of members) {
    if (member.role === "coordinator" || !LIVE_WORKER_STATES.has(member.state)) continue;
    live += 1;
  }
  return live;
};
