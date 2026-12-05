import type { CleanupResult } from "../workspace/workspace-manager.ts";
import { SwarmError } from "./errors.ts";
import type { RosterPatch } from "./roster.ts";
import type { RuntimeCore } from "./worker-core.ts";
import { clearIdleTimeout } from "./worker-idle.ts";
import { settleHandlers } from "./worker-turn.ts";
import type { KilledWorker } from "./worker-types.ts";
import { parkedAt } from "./worker-wake.ts";

/**
 * Tear one member down. Board and workspace effects are all keyed to this member, so a killed
 * worker's helpers keep their rows, sessions, and workspaces and stay manageable.
 */
export async function killWorker(core: RuntimeCore, name: string): Promise<KilledWorker> {
  const { board, roster, state, workspace } = core;
  const member = roster.get(name);
  if (member === undefined) throw new SwarmError(`unknown member "${name}"`);
  if (member.role === "coordinator") {
    throw new SwarmError("the coordinator record cannot be killed");
  }
  if (member.state === "killed") throw new SwarmError(`member "${name}" is already killed`);

  board.unregisterWait(name);
  const live = state.live.get(name);
  if (live !== undefined) {
    // The deadline a settled turn armed is cancelled before the session goes, so no suspension
    // can fire against a member that is already torn down.
    clearIdleTimeout(live);
    live.disposed = true;
    live.unsubscribe();
    state.live.delete(name);
    await live.session.abort().catch(() => undefined);
    live.session.dispose();
  }

  let cleanup: CleanupResult = { status: "noop" };
  if (member.workspaceRecord !== null) {
    cleanup = await workspace.cleanup(name, member.workspaceRecord);
  }

  const patch: RosterPatch = { state: "killed" };
  if (cleanup.status === "cleanup_pending" && member.workspaceRecord !== null) {
    patch.workspaceRecord = { ...member.workspaceRecord, cleanupPending: true };
  }
  await roster.update(name, patch);

  return { name, workspace: { status: cleanup.status } };
}

/**
 * Retry the workspace removal a `kill` left outstanding, once, at the swarm's open. It sits beside
 * `kill` because that is where `cleanupPending: true` is written: the flag keeps one owner, and
 * the write that clears it needs no second reader of the roster or of the workspace manager.
 *
 * Three invariants hold here. Only a `killed` row whose record reads `cleanupPending: true` is
 * retried: `kill` writes the flag together with `killed`, and only a killed member's managed
 * workspace is certain to be nobody's `cwd` — a `stopped` member revives into its own — while a
 * killed row without the flag may have been cleaned already, and a blind removal of it would pay a
 * doomed Git call per open. `cleanupPending: true` means exactly that a removal is outstanding, so
 * it is cleared only after `cleanup` reports `cleaned`, in one write that leaves the record's other
 * fields and the row as they were. A retry that cannot remove the workspace writes nothing, so the
 * row survives unchanged for the next open, and `cleanup`'s own `cleanup_pending` result is the
 * whole of the failure handling: it never throws, and an open must never fail over a workspace.
 */
export async function retryPendingCleanup(core: RuntimeCore): Promise<void> {
  const { roster, workspace } = core;
  // `members()` hands out copies, so a write below cannot change a row this loop has not reached.
  for (const member of roster.members()) {
    if (member.state !== "killed") continue;
    const record = member.workspaceRecord;
    if (record === null || !record.cleanupPending) continue;
    const cleaned = await workspace.cleanup(member.name, record);
    // `noop` and `cleanup_pending` both write nothing: only a workspace this retry removed is
    // reported as no longer pending.
    if (cleaned.status !== "cleaned") continue;
    await roster.update(member.name, {
      workspaceRecord: { ...record, cleanupPending: false },
    });
  }
}

/** Abort and dispose every live session, then wait for the writes their handlers still owe. */
export async function disposeWorkers(core: RuntimeCore): Promise<void> {
  const { state } = core;
  for (const [name, live] of [...state.live]) {
    clearIdleTimeout(live);
    live.disposed = true;
    live.unsubscribe();
    state.live.delete(name);
    await live.session.abort().catch(() => undefined);
    live.session.dispose();
  }
  // Every subscription is gone, so no handler can start; the ones still running wrote their rows
  // after the sessions reported idle, and a caller that closes the swarm directory waits for them.
  await settleHandlers(core);
  // The scan is a cache of the disk, not state a member owns, so it goes with the sessions that
  // read it: a spawn after this dispose discovers the disk again.
  core.resources.clear();
}

/**
 * Tear the whole pool down for a Pi session that is ending: abort every live session, wait for
 * them together against one deadline, then dispose them whether or not they settled, and persist
 * every surviving member as `stopped` so the next `session_start` restores them. A `stopped` row is
 * the one row that carries a park point, and it records where the member's board park sits right
 * now (or none), so the restore re-parks that member exactly where it was and never re-delivers a
 * mention its park already consumed. A session that hangs its abort is force-disposed at the
 * deadline; Pi exit must never wait on it.
 */
export async function shutdownWorkers(core: RuntimeCore, timeoutMs: number): Promise<void> {
  const { roster, state } = core;
  if (state.closed) return;
  state.closed = true;
  const live = [...state.live.values()];
  state.live.clear();
  const aborts: Promise<void>[] = [];
  for (const worker of live) {
    clearIdleTimeout(worker);
    worker.disposed = true;
    worker.unsubscribe();
    aborts.push(
      worker.session.abort().then(
        () => undefined,
        () => undefined,
      ),
    );
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([Promise.all(aborts), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  for (const worker of live) worker.session.dispose();
  // A settle that landed just before the abort writes its member's last row here; waiting for it
  // first is what keeps that `waiting` row from overwriting the `stopped` mark written below.
  await settleHandlers(core);
  for (const member of roster.members()) {
    if (member.role === "coordinator" || member.state === "killed") continue;
    // The session is ending and the board is about to close, so a failed write has nowhere to be
    // reported; losing one `stopped` marker only means the next start re-marks the row. The park
    // point is read before this write and replaced either way, so a stale point a live row still
    // carried cannot survive the restart.
    const parkedOn = parkedAt(core, member.name);
    await roster.update(member.name, { state: "stopped", parkedOn }).catch(() => undefined);
  }
  // Nothing can spawn or revive after the close, so the cache has no reader left; dropping it
  // keeps a torn-down swarm from holding the discovery, and its scanner, alive.
  core.resources.clear();
}
