import type { BoardPost } from "../board/board-store.ts";
import type { RuntimeCore } from "./worker-core.ts";
import { revive } from "./worker-revival.ts";

/** The text a wake dispatches, so the worker knows which post woke it without reading the board. */
const wakeText = (post: BoardPost): string =>
  `#${post.seq} ${post.member} in ${post.channel}: ${post.text}`;

/** The `BoardStore` wake handler: queue the posts and hand them to the session when it can take them. */
export async function wake(
  core: RuntimeCore,
  member: string,
  posts: readonly BoardPost[],
): Promise<void> {
  const { board, roster, state } = core;
  if (state.closed) return;
  const live = state.live.get(member);
  const reviving = live === undefined || live.disposed;
  // The board consumed this member's park to hand over these posts, and the post observer skips a
  // `stopped` row, so a post written while the reopen below runs would reach nobody. Re-arming the
  // park at the last post handed, before the reopen's first await, keeps a park on the member for
  // that whole window: a post landing in it is dispatched to this handler and queued once the
  // session is back. The park is the one hand-over, exactly as it is on any other wake.
  const holdsPark = reviving && roster.get(member)?.state === "stopped";
  if (holdsPark) armPark(core, member, posts);
  // The reopen is handed every post of this wake, so a failure is reported on each receipt that
  // is still open and no mention that shared the reopen is left looking delivered.
  if (reviving) await revive(core, member, posts);
  const target = state.live.get(member);
  if (target === undefined || target.disposed) {
    // The board drops a waiter before this handler runs, so a stopped member would never hear the
    // next mention if nothing re-armed it. The posts it could not take are dropped with it; the
    // notice the failed revival posts, and the warning on the receipt of every post the reopen
    // was handed, are what tell its spawner, and only a fresh mention retries.
    if (roster.get(member)?.state === "stopped") armPark(core, member, posts);
    return;
  }
  // A hand-over consumes whatever park the member held, on every route: the board's own dispatch
  // drops its subscription before calling this handler, the extension's post observer reaches a
  // member no park caught, and a caller may hand posts over directly. A live member is the post
  // observer's to reach from here on, so nothing may report it as still parked — neither table.
  board.unregisterWait(member);
  target.pending.push(...posts);
  // A post handed over is taken, not only one the member read itself: recording the hand-over as
  // this member's read moves the board's position as the post is queued, so a status row reports
  // the delivery before the turn that takes it even starts, and a queued post of a member killed
  // mid-turn stays recorded. One writer of the read position, so the board's non-rewinding rule
  // keeps living in one place. The park the board consumed to make this hand-over is gone with it,
  // so no roster write records that either.
  board.readBoard({ member, seqs: posts.map((post) => post.seq) });
  void flushWakes(core, member);
}

/** Hand a live member's queued board posts to its session as one turn, if it can take them now. */
export async function flushWakes(core: RuntimeCore, name: string): Promise<void> {
  const { state } = core;
  const live = state.live.get(name);
  if (live === undefined || live.disposed) return;
  // A recovery is aborting this session, so a turn started now would land in the session being
  // failed and end with it. The post stays queued and the recovery's own flush prompts it once
  // the abort has finished.
  if (live.failing) return;
  if (live.dispatching || live.session.isStreaming) return;
  if (live.pending.length === 0) return;
  const posts = live.pending.splice(0, live.pending.length);
  await core.dispatch(name, posts.map(wakeText).join("\n"));
}

/**
 * Park `member` at the newest post handed to it and hand over anything newer it is unread on, so a
 * mention that landed while it had no session is not lost. Returns whether the park was armed: an
 * unread mention that is handed over leaves no park behind for the caller to clear.
 */
export function armPark(core: RuntimeCore, member: string, posts: readonly BoardPost[]): boolean {
  const since = posts.reduce((highest, post) => Math.max(highest, post.seq), 0);
  return armParkAt(core, member, since);
}

/**
 * Arm a mentions park at `since` and hand over anything newer the member is unread on, so a post
 * that landed while it had no subscription is not lost. Returns whether the park was armed: an
 * unread post that is handed over leaves no park behind for the caller to clear. Both callers arm
 * the same park — a member that just settled, and one a suspension found holding none — so there
 * is no mode to pass: a park the member made for itself never reaches this helper, which is what
 * keeps its own point and mode.
 */
export function armParkAt(core: RuntimeCore, member: string, since: number): boolean {
  const armed = core.board.wait({ member, since, mentionsOnly: true });
  if (armed.status === "unread") {
    // A mention that landed while the revival was running is unread at `since`; hand it over so the
    // member hears it instead of the board leaving the member with no subscription.
    void wake(core, member, armed.posts);
    return false;
  }
  return true;
}

/**
 * The point a member's current park sits at, or `null` when the board holds none for it. The
 * board's own roster view is the one place a park's point lives, so a suspension reads it rather
 * than keeping a second copy that could disagree.
 */
export function parkedAt(core: RuntimeCore, name: string): number | null {
  const status = core.board.readBoard({ member: name, status: true });
  if (status.kind !== "roster") return null;
  const row = status.members.find((member) => member.name === name);
  return row?.parkedOn ?? null;
}

/** The seq of the last post a member may see, where a member that holds no park re-parks. */
export function visibleHead(core: RuntimeCore, name: string): number {
  // Reading here must not look like a read by the member: the newest visible post comes from
  // `recentPosts`, which moves no read position, the same expression a restore parks at.
  const recent = core.board.recentPosts(name, 1);
  return recent.at(-1)?.seq ?? 0;
}
