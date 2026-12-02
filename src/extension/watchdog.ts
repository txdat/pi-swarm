import type { BoardPost } from "../board/board-store.ts";
import type { RosterMember } from "../runtime/roster.ts";

/** The interval a stall watchdog ticks at unless its owner configures another one. */
export const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;

/** How many unchanged ticks in a row make a quiet swarm dormant. */
export const WATCHDOG_IDLE_TICKS = 5;

const PARK = "swarm_wait({ since: <head seq>, mentions_only: false })";

/** The synthetic prompt one tick hands an idle monitor. */
export const TICK_PROMPT = `[tick] Watchdog tick: read the board and check the workers, then post the coordinator only what a stall needs. Do not do a worker's task. If nothing needs the coordinator, park again with ${PARK}.`;

/** The synthetic prompt that wakes a monitor when a dormant swarm becomes active again. */
export const RESUME_PROMPT = `[tick] The swarm is active again after dormancy: read the board since your park point, alert the coordinator only if something is stalled, then park with ${PARK}.`;

/** One scheduled tick's callback. */
export interface WatchdogTick {
  (): void;
}

/** The timer seam, so a test can drive ticks and prove how the interval is created and cleared. */
export interface WatchdogScheduler {
  setInterval(tick: WatchdogTick, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export type WatchdogState = "stopped" | "active" | "dormant";

/** Why a watchdog went dormant; one reason per transition the stall-monitor contract requires. */
export type DormantReason = "done" | "no-members" | "idle";

export interface TickResult {
  outcome: "skipped" | "ticked" | "dormant";
  reason?: DormantReason;
  woken: string[];
}

export interface StallWatchdogOptions {
  /** The persisted roster, the only source of roles and states the watchdog may consult. */
  members(): readonly RosterMember[];
  /** Offer one monitor the synthetic prompt; `false` when that monitor cannot take it now. */
  wake(name: string, text: string): Promise<boolean>;
  intervalMs?: number;
  scheduler?: WatchdogScheduler;
}

/** Not implemented yet: this stub only fixes the module boundary the tests import. */
export class StallWatchdog {
  start(): void {
    throw new Error("StallWatchdog is not implemented");
  }

  stop(): void {
    throw new Error("StallWatchdog is not implemented");
  }

  observe(_post: BoardPost): void {
    throw new Error("StallWatchdog is not implemented");
  }

  async runTick(): Promise<TickResult> {
    throw new Error("StallWatchdog is not implemented");
  }

  state(): WatchdogState {
    throw new Error("StallWatchdog is not implemented");
  }

  dormantReason(): DormantReason | null {
    throw new Error("StallWatchdog is not implemented");
  }

  dispose(): void {
    throw new Error("StallWatchdog is not implemented");
  }
}
