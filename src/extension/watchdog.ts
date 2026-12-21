import type { BoardPost } from "../board/board-store.ts";
import { isMonitorName } from "../runtime/names.ts";
import type { RosterMember } from "../runtime/roster.ts";

/** Default stall-watchdog interval (3 minutes, matching `agy`'s monitor schedule). */
export const DEFAULT_WATCHDOG_INTERVAL_MS = 180_000;

/** How many unchanged ticks in a row make a quiet swarm dormant. */
export const WATCHDOG_IDLE_TICKS = 5;

const PARK = "swarm_wait({ mentions_only: false })";

export const TICK_PROMPT = `[tick] Watchdog tick: read the board and check the workers, then post the coordinator only what a stall needs. Do not do a worker's task or open "read <path>" notes that do not mention you. If nothing needs the coordinator, park again with ${PARK}.`;
export const RESUME_PROMPT = `[tick] The swarm is active again after dormancy: read the board since your park point, alert the coordinator only if something is stalled (skip "read <path>" notes that do not mention you), then park with ${PARK}.`;

export type WatchdogTick = () => void;

export interface WatchdogScheduler {
  setInterval(tick: WatchdogTick, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export type WatchdogState = "stopped" | "active" | "dormant";
export type DormantReason = "done" | "no-members" | "idle";

export interface TickResult {
  outcome: "skipped" | "ticked" | "dormant";
  reason?: DormantReason;
  woken: string[];
}

export interface StallWatchdogOptions {
  members(): readonly RosterMember[];
  wake(name: string, text: string): Promise<boolean>;
  restored?: BoardPost;
  intervalMs?: number;
  scheduler?: WatchdogScheduler;
}

const COORDINATOR = "coordinator";

const nodeScheduler: WatchdogScheduler = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

const unref = (handle: unknown): void => {
  const candidate = handle as { unref?: () => void } | null | undefined;
  candidate?.unref?.();
};

const isDonePost = (post: BoardPost): boolean =>
  post.member === COORDINATOR &&
  /^\[done\](?:\s|$)/.test(post.text.trim()) &&
  post.mentions.length === 0;

/**
 * Watchdog interval that ticks waiting `monitor`/`monitor-N` workers while active, and clears its
 * timer (dormant) on coordinator `[done]`, zero live workers, or five unchanged idle ticks.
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
    if (options.restored !== undefined) {
      this.#head = options.restored.seq;
      if (isDonePost(options.restored)) this.#dormant("done");
    }
  }

  state(): WatchdogState {
    return this.#state;
  }

  dormantReason(): DormantReason | null {
    return this.#reason;
  }

  start(): void {
    if (this.#disposed || this.#state === "active") return;
    if (this.#state === "dormant" && this.#reason === "done") return;
    if (!this.#hasMonitor(this.#members())) return;
    this.#activate();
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

  observe(post: BoardPost): void {
    if (this.#disposed) return;
    this.#head = post.seq;
    if (isDonePost(post)) {
      this.#dormant("done");
      return;
    }
    if (this.#state !== "dormant") return;
    if (isMonitorName(post.member)) return;
    const wakeMonitors = this.#reason !== "no-members" || this.#hasLiveWorker(this.#members());
    this.#activate();
    if (wakeMonitors) void this.#wakeMonitors(RESUME_PROMPT);
  }

  async runTick(): Promise<TickResult> {
    if (this.#disposed || this.#state !== "active") return { outcome: "skipped", woken: [] };
    const members = this.#members();
    if (!this.#hasMonitor(members)) return this.#dormant("no-members");
    if (!this.#hasLiveWorker(members)) return this.#dormant("no-members");

    // A monitor's own turn is the watch itself, not swarm work: it must not reset the idle count
    // forever. Other live workers, the coordinator, and monitors as states still shape the signature.
    const working = members.some(
      (member) => member.state === "working" && !isMonitorName(member.name),
    );
    const signature = this.#signatureOf(members);
    if (working) this.#idleTicks = 0;
    else if (signature === this.#signature) this.#idleTicks += 1;
    else this.#idleTicks = 1;
    this.#signature = signature;
    if (!working && this.#idleTicks >= WATCHDOG_IDLE_TICKS) return this.#dormant("idle");

    return { outcome: "ticked", woken: await this.#wakeMonitors(TICK_PROMPT) };
  }

  #hasMonitor(members: readonly RosterMember[]): boolean {
    return members.some((member) => isMonitorName(member.name) && member.state !== "killed");
  }

  #hasLiveWorker(members: readonly RosterMember[]): boolean {
    return members.some(
      (member) =>
        member.name !== COORDINATOR &&
        !isMonitorName(member.name) &&
        (member.state === "spawning" || member.state === "working" || member.state === "waiting"),
    );
  }

  #signatureOf(members: readonly RosterMember[]): string {
    const states = members
      .filter((member) => member.state !== "killed")
      .map((member) => `${member.name}:${member.state}`)
      .sort();
    return `${this.#head}|${states.join(",")}`;
  }

  async #wakeMonitors(text: string): Promise<string[]> {
    const woken: string[] = [];
    for (const member of this.#members()) {
      if (this.#disposed || this.#state !== "active") break;
      if (
        !isMonitorName(member.name) ||
        (member.state !== "waiting" && member.state !== "stopped")
      ) {
        continue;
      }
      const taken = await this.#wake(member.name, text).catch(() => false);
      if (taken) woken.push(member.name);
    }
    return woken;
  }

  #activate(): void {
    if (this.#disposed || !this.#hasMonitor(this.#members())) return;
    this.#state = "active";
    this.#reason = null;
    this.#idleTicks = 0;
    this.#signature = undefined;
    if (this.#handle !== undefined) return;
    const handle = this.#scheduler.setInterval(() => {
      void this.runTick().catch(() => undefined);
    }, this.#intervalMs);
    unref(handle);
    this.#handle = handle;
  }

  #dormant(reason: DormantReason): TickResult {
    this.#state = "dormant";
    this.#reason = reason;
    this.#clear();
    return { outcome: "dormant", reason, woken: [] };
  }

  #clear(): void {
    if (this.#handle === undefined) return;
    this.#scheduler.clearInterval(this.#handle);
    this.#handle = undefined;
  }
}
