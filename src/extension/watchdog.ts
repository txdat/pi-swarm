import type { BoardPost } from "../board/board-store.ts";
import { isMonitorName } from "../runtime/names.ts";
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
export type WatchdogTick = () => void;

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
  /** The newest board post a restored swarm already holds; omitted when there is none. */
  restored?: BoardPost;
  intervalMs?: number;
  scheduler?: WatchdogScheduler;
}

const COORDINATOR = "coordinator";
const DONE = "[done]";

const nodeScheduler: WatchdogScheduler = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * Keep the timer from holding Pi's process open: `CT-4` requires
 * `setInterval(...).unref()`, so a watchdog that outlives its session must still let Pi exit.
 */
const unref = (handle: unknown): void => {
  const candidate = handle as { unref?: () => void } | null | undefined;
  if (candidate !== null && candidate !== undefined && typeof candidate.unref === "function") {
    candidate.unref();
  }
};

/**
 * The stall watchdog: one interval that offers an idle monitor a synthetic tick while a swarm is
 * active, and goes dormant — timer cleared — when the coordinator posts `[done]`, when no live
 * worker remains, or when the board and the roster have not changed for five ticks with nobody
 * working. Any later board post resumes it.
 *
 * Invariants: exactly one interval exists while `state()` is `"active"` and none otherwise; a
 * disposed watchdog observes nothing; the roster is read only through `members()`.
 */
export class StallWatchdog {
  readonly #members: () => readonly RosterMember[];
  readonly #wake: (name: string, text: string) => Promise<boolean>;
  readonly #intervalMs: number;
  readonly #scheduler: WatchdogScheduler;

  #state: WatchdogState = "stopped";
  #reason: DormantReason | null = null;
  #handle: unknown;
  #disposed = false;
  #head = 0;
  #signature: string | undefined;
  #idleTicks = 0;

  constructor(options: StallWatchdogOptions) {
    this.#members = options.members;
    this.#wake = options.wake;
    this.#intervalMs = options.intervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.#scheduler = options.scheduler ?? nodeScheduler;
    if (options.restored !== undefined) this.#restore(options.restored);
  }

  state(): WatchdogState {
    return this.#state;
  }

  dormantReason(): DormantReason | null {
    return this.#reason;
  }

  start(): void {
    if (this.#disposed || this.#state === "active") return;
    // A restored `[done]` swarm stays dormant, exactly as the live post left it: a reload is not a
    // board post, so starting a timer for it would spend an interval going dormant again.
    if (this.#state === "dormant" && this.#reason === "done") return;
    this.#state = "active";
    this.#reason = null;
    this.#idleTicks = 0;
    this.#signature = undefined;
    this.#schedule();
  }

  stop(): void {
    if (this.#disposed) return;
    this.#state = "stopped";
    this.#clear();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#state = "stopped";
    this.#clear();
  }

  /**
   * Replay the one post a restored swarm ended on. Unlike `observe` it only records the head and a
   * coordinator `[done]`, so a restore wakes no monitor for a post the previous session saw.
   */
  #restore(post: BoardPost): void {
    this.#head = post.seq;
    if (post.member === COORDINATOR && post.text.includes(DONE)) this.#dormant("done");
  }

  /**
   * One durable board post. The head is tracked for the idle comparison; a coordinator `[done]`
   * outranks a resume, so a repeated `[done]` cannot restart a dormant timer.
   */
  observe(post: BoardPost): void {
    if (this.#disposed) return;
    this.#head = post.seq;
    if (post.member === COORDINATOR && post.text.includes(DONE)) {
      this.#dormant("done");
      return;
    }
    if (this.#state !== "dormant") return;
    this.#state = "active";
    this.#reason = null;
    this.#idleTicks = 0;
    this.#signature = undefined;
    this.#schedule();
    void this.#wakeMonitors(RESUME_PROMPT);
  }

  async runTick(): Promise<TickResult> {
    if (this.#disposed || this.#state !== "active") return { outcome: "skipped", woken: [] };
    const members = this.#members();
    const workers = members.filter(
      (member) => member.name !== COORDINATOR && !isMonitorName(member.name),
    );
    // A stopped member can act again only through a mention, and a mention is a board post that
    // resumes a dormant watchdog, so only spawning, working, and waiting workers count as live.
    const live = workers.some(
      (member) =>
        member.state === "spawning" || member.state === "working" || member.state === "waiting",
    );
    if (!live) return this.#dormant("no-members");

    // The coordinator row is a fixed `working` record, never a turn, so it takes no part in either
    // the idle signature or the "nobody working" test; otherwise dormancy would be unreachable.
    const working = workers.some((member) => member.state === "working");
    const signature = this.#signatureOf(members);
    if (working) this.#idleTicks = 0;
    else if (signature === this.#signature) this.#idleTicks += 1;
    else this.#idleTicks = 1;
    this.#signature = signature;
    if (!working && this.#idleTicks >= WATCHDOG_IDLE_TICKS) return this.#dormant("idle");

    return { outcome: "ticked", woken: await this.#wakeMonitors(TICK_PROMPT) };
  }

  #signatureOf(members: readonly RosterMember[]): string {
    const states = members
      .filter((member) => member.name !== COORDINATOR)
      .map((member) => `${member.name}:${member.state}`)
      .sort();
    return `${this.#head}|${states.join(",")}`;
  }

  async #wakeMonitors(text: string): Promise<string[]> {
    const woken: string[] = [];
    for (const member of this.#members()) {
      if (!isMonitorName(member.name) || member.state !== "waiting") continue;
      // A monitor that cannot take the prompt now is skipped, never queued: a tick must not turn
      // into a backlog of synthetic turns once the monitor is free again.
      const taken = await this.#wake(member.name, text).catch(() => false);
      if (taken) woken.push(member.name);
    }
    return woken;
  }

  #dormant(reason: DormantReason): TickResult {
    this.#state = "dormant";
    this.#reason = reason;
    this.#clear();
    return { outcome: "dormant", reason, woken: [] };
  }

  #schedule(): void {
    if (this.#handle !== undefined) return;
    const handle = this.#scheduler.setInterval(() => {
      void this.runTick().catch(() => undefined);
    }, this.#intervalMs);
    unref(handle);
    this.#handle = handle;
  }

  #clear(): void {
    if (this.#handle === undefined) return;
    this.#scheduler.clearInterval(this.#handle);
    this.#handle = undefined;
  }
}
