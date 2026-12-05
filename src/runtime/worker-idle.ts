import type { RosterState } from "./roster.ts";
import type { LiveWorker, RuntimeCore } from "./worker-core.ts";
import { armParkAt, parkedAt, visibleHead } from "./worker-wake.ts";

/**
 * Whether a live member is in the middle of work, so a suspension must leave it alone: a turn it is
 * dispatching or streaming, a failed turn it is recovering, or a board wake it still has to take.
 */
const isBusy = (live: LiveWorker): boolean =>
  live.dispatching || live.failing || live.session.isStreaming || live.pending.length > 0;

/**
 * Arm a settled worker's idle deadline. Nothing is armed for a host that configured no timeout or
 * `0`, so an unset setting keeps today's behavior exactly: a `waiting` worker stays live until the
 * swarm ends. The deadline is `unref`'d, the rule the watchdog's interval already follows, so a
 * pending suspension never keeps Pi's process alive.
 */
export function armIdleTimeout(core: RuntimeCore, name: string): void {
  const timeoutMs = core.options.idleTimeoutMs;
  if (timeoutMs === undefined || timeoutMs <= 0) return;
  const live = core.state.live.get(name);
  if (live === undefined || live.disposed) return;
  // A member that is not idle in this exact sense must never be armed for disposal: a turn it is
  // dispatching or streaming, a failed turn it is recovering, and a board wake it still has to
  // take would go with the session.
  if (isBusy(live)) return;
  clearIdleTimeout(live);
  const timer = setTimeout(() => {
    // A suspension that fails must not become an unhandled rejection on a timer with no caller.
    void suspendIdle(core, name).catch(() => undefined);
  }, timeoutMs);
  timer.unref();
  live.timer = timer;
}

/** Cancel a member's pending idle deadline, on every path that starts work or tears it down. */
export function clearIdleTimeout(live: LiveWorker): void {
  if (live.timer === undefined) return;
  clearTimeout(live.timer);
  live.timer = undefined;
}

/**
 * Suspend one idle `waiting` worker: write the `stopped` row that frees its live-worker slot, then
 * dispose the session whose conversation that row's session file keeps. The order is what makes a
 * mention that lands during the transition reach the session it was meant for: the park is armed
 * first, while the row still reads `waiting`, so a post written in the window is handed to the
 * live session instead of being dropped, and the re-verification below then finds the member busy
 * and suspends nothing. A member that cannot be reopened is never suspended, because that would
 * turn a live idle worker into one every later mention could only warn about.
 */
async function suspendIdle(core: RuntimeCore, name: string): Promise<void> {
  const { roster } = core;
  if (core.state.closed) return;
  const live = core.state.live.get(name);
  if (live === undefined || live.disposed) return;
  const member = roster.get(name);
  // Only a `waiting` worker is suspended. A monitor is driven by the watchdog's tick, which reaches
  // only a live session, so a suspended one would end stall monitoring with no signal; the
  // coordinator is the host's own session and never enters the live map at all.
  if (member === undefined || member.role !== "worker" || member.state !== "waiting") return;
  if (isBusy(live)) return;
  // The live session's own file first, so the row names the conversation this session wrote.
  const sessionFile = live.session.sessionFile ?? member.sessionFile;
  if (sessionFile === undefined || sessionFile === null) return;

  const turns = live.turns;
  // A park first, and the point it leaves armed second: the board is the only route into a
  // `stopped` member, so arming after the write would leave a window in which a mention is neither
  // an observer target nor a park's. A park the member made for itself is left exactly as it is,
  // mode and point, so an explicit `mentions_only: false` wait keeps its reach.
  if (parkedAt(core, name) === null) armParkAt(core, name, visibleHead(core, name));
  const parkedOn = parkedAt(core, name) ?? visibleHead(core, name);
  await roster.update(name, { state: "stopped", parkedOn, sessionFile });

  // The two write orders are indistinguishable from here, so the row alone cannot answer whether
  // the member took work. The re-verification reads the same busy set, plus the turn counter and
  // the row, and only a member that is still this suspension's idle one is disposed.
  const current = core.state.live.get(name);
  if (core.state.closed || current !== live) return;
  const row = roster.get(name);
  if (isBusy(live) || live.turns !== turns || row?.state !== "stopped") {
    // A turn started inside the window — or a wake it still holds, or a recovery it is in — so the
    // member is live and the row must not read `stopped` over it: the post observer skips that row
    // and the member would be unreachable until a reload. Repair the row to what the live member
    // is and record no park point: the board owns that, and a live row's point is a leftover of an
    // earlier suspension that nothing reads.
    const resumed: RosterState = isBusy(live) ? "working" : "waiting";
    if (parkedAt(core, name) === null) armParkAt(core, name, visibleHead(core, name));
    await roster.update(name, { state: resumed });
    return;
  }

  live.disposed = true;
  live.unsubscribe();
  clearIdleTimeout(live);
  core.state.live.delete(name);
  // A mention that lands between this removal and the abort's resolution finds no live entry, so
  // it revives the member and opens a second session on the same file while this one is still
  // aborting. The aborting session is idle by then, so no wrong result follows: what the old
  // session may still append after the new one's snapshot is left for the next reopen to show, and
  // closing that window would need the disposal to hold the section against a revival.
  await live.session.abort().catch(() => undefined);
  // The removal above is the claim: every other owner — `kill`, `dispose`, `shutdown`, another
  // suspension — reaches a session only through the live map, and this entry left that map in the
  // same synchronous block that marked it disposed, so no other owner can reach this session now
  // and this call is its only one. Re-reading `core.state.closed` here would leak instead of
  // protect: a teardown that began during this abort already dropped the entry from its own
  // snapshot, so a closed branch would skip the one dispose that can still run.
  live.session.dispose();
}
