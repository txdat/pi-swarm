import type { BoardPost } from "../board/board-store.ts";
import { SwarmError } from "./errors.ts";
import { DEFAULT_MAX_LIVE_WORKERS, liveWorkerCount } from "./live-workers.ts";
import type { RosterMember } from "./roster.ts";
import { detail, type LiveWorker, type Revival, type RuntimeCore } from "./worker-core.ts";
import { reopenWorkerSession } from "./worker-session.ts";

/**
 * Reopen a `stopped` member's persisted session so the posts waiting for it have a session again.
 * A member that cannot be reopened stays stopped and the member responsible for it is told, so a
 * mention never disappears silently; its board subscription is re-armed so a later mention retries
 * the revival instead of finding nobody subscribed. Concurrent mentions share the one reopen.
 * Returns the warning of a failed reopen to every mention the reopen was handed, including one
 * that arrived while it ran: a post that reopen could not deliver is reported, never silent.
 */
export async function revive(
  core: RuntimeCore,
  name: string,
  posts: readonly BoardPost[],
): Promise<string | null> {
  const { roster, state } = core;
  if (state.closed) return null;
  const handed = posts.map((post) => post.seq);
  const last = state.revivals.get(name);
  if (last !== undefined && !last.done) {
    for (const seq of handed) last.witnesses.add(seq);
    await last.outcome;
    return null;
  }
  const member = roster.get(name);
  if (member === undefined || member.state !== "stopped") return null;

  const revival: Revival = {
    trigger: posts.at(-1)?.seq ?? 0,
    witnesses: new Set(handed),
    outcome: reopen(core, name, member),
    done: false,
  };
  state.revivals.set(name, revival);
  try {
    return await revival.outcome;
  } finally {
    revival.done = true;
  }
}

/**
 * The warnings of the revivals `seq` was handed to, each awaited at most for its own reopen. A
 * revival outlives the post that started it, so its outcome is collected here instead of being
 * returned through the board's synchronous wake; a mention that landed while it ran is a witness,
 * so a failed reopen reports on that post too.
 */
export async function revivalWarnings(core: RuntimeCore, seq: number): Promise<string[]> {
  const triggered = [...core.state.revivals.values()].filter(
    (revival) => revival.trigger === seq || revival.witnesses.has(seq),
  );
  const warnings: string[] = [];
  for (const revival of triggered) {
    const warning = await revival.outcome;
    if (warning !== null) warnings.push(warning);
  }
  return warnings;
}

/**
 * Reopen one member's session; returns the receipt warning of a failure, or `null` on success. It
 * never rejects: the mention that triggered it holds a committed seq, so a receipt awaiting the
 * reopen must not turn this failure into a failed post.
 */
async function reopen(
  core: RuntimeCore,
  name: string,
  member: RosterMember,
): Promise<string | null> {
  const { roster, state } = core;
  try {
    if (member.sessionFile === null) {
      throw new SwarmError(`member "${name}" has no session file to reopen`);
    }
    if (member.model === null) throw new SwarmError(`member "${name}" has no model to reopen`);
    const model = core.resolveModel(member.model);
    // A revival opens the same in-process session a spawn does, so it obeys the same cap. A
    // reopen that has not yet written its `working` row reserves its slot, so two mentions
    // arriving at one free slot cannot both open a session.
    const limit = core.options.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
    const liveNow = liveWorkerCount(roster.members()) + state.reserved.size;
    if (liveNow >= limit) {
      const reason = `${liveNow} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`;
      return announceFailedRevival(
        core,
        name,
        `worker "${name}" was not revived: ${reason}`,
        `@${name} was not revived and is still stopped: ${reason}`,
      );
    }
    const cwd = member.workspaceRecord?.path ?? core.options.coordinatorCwd;
    // The reservation outlives session creation: the roster row is what every other capacity
    // check reads, so the slot stays taken until that row says `working`.
    state.reserved.add(name);
    try {
      const session = await reopenWorkerSession(core.sessions, {
        cwd,
        model,
        worker: {
          name,
          role: member.role,
          channels: member.channels,
          spawner: member.spawner,
          workspace: { mode: member.workspaceRecord?.mode ?? "inherit", path: cwd },
        },
        sessionFile: member.sessionFile,
      });
      const live: LiveWorker = {
        session,
        unsubscribe: () => undefined,
        pending: [],
        failure: null,
        dispatching: false,
        failing: false,
        disposed: false,
        turns: 0,
        timer: undefined,
      };
      state.live.set(name, live);
      try {
        live.unsubscribe = core.observe(name, session);
        // The roster is the authority on who is live, so a reopen that cannot record `working`
        // leaves no session behind for the next revival to collide with.
        await roster.update(name, {
          state: "working",
          sessionFile: session.sessionFile ?? member.sessionFile,
        });
      } catch (error) {
        live.disposed = true;
        live.unsubscribe();
        state.live.delete(name);
        session.dispose();
        throw error;
      }
    } finally {
      state.reserved.delete(name);
    }
    return null;
  } catch (error) {
    const reason = `could not be revived and is still stopped: ${detail(error)}`;
    return announceFailedRevival(core, name, `worker "${name}" ${reason}`, `@${name} ${reason}`);
  }
}

/**
 * Announce a failed revival on the board and return the warning its receipt carries. The notice is
 * best effort: it appends a second board post after the mention that triggered the revival is
 * already durable, so a notice that cannot be written is reported in the warning instead of
 * failing the receipt for that mention.
 */
async function announceFailedRevival(
  core: RuntimeCore,
  name: string,
  notice: string,
  warning: string,
): Promise<string> {
  try {
    await core.report(name, notice);
    return warning;
  } catch (error) {
    return `${warning}; the board notice could not be posted: ${detail(error)}`;
  }
}
