import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { WorkspaceRecord } from "../workspace/workspace-manager.ts";
import { SwarmError } from "./errors.ts";
import { detail, type LiveWorker, type RuntimeCore } from "./worker-core.ts";
import { startWorkerSession } from "./worker-session.ts";
import type { SpawnedWorker, SpawnWorkerInput } from "./worker-types.ts";

/**
 * Spawn a worker. Every step up to the brief is rollback-safe: a workspace or session failure
 * removes the tentative roster row and the workspace this call created, so a failed spawn is
 * indistinguishable from one that never happened, and the board brief is appended only once the
 * session exists and is durable before the brief is dispatched. A kill that lands before the row
 * reads `working` ends the spawn instead: the row is the kill's, and the spawn undoes the session
 * and workspace that kill could not reach, so no member is resurrected and nothing is leaked.
 *
 * A batch spawns several workers at once, and those spawns share the board's append order, so the
 * brief turn is released here whatever happens: `startSpawn` releases it once its brief is durable,
 * and this wrapper releases it when the spawn fails first, so a failed name never holds the names
 * after it open.
 */
export async function spawnWorker(
  core: RuntimeCore,
  input: SpawnWorkerInput,
): Promise<SpawnedWorker> {
  let released = false;
  const releaseTurn = (): void => {
    if (released) return;
    released = true;
    input.briefOrder?.release();
  };
  try {
    return await startSpawn(core, input, releaseTurn);
  } finally {
    releaseTurn();
  }
}

/** One spawn's body; `releaseTurn` hands the batch's next name its brief turn. See `spawnWorker`. */
async function startSpawn(
  core: RuntimeCore,
  input: SpawnWorkerInput,
  releaseTurn: () => void,
): Promise<SpawnedWorker> {
  const { board, roster, state, workspace } = core;
  if (state.closed) throw new SwarmError("the swarm is shutting down and cannot spawn a worker");
  const model = core.resolveModel(input.model);
  const spawnStartSeq = board.head();
  await roster.add({
    name: input.name,
    role: input.role,
    spawner: input.caller,
    model: input.model,
    channels: input.channels,
  });

  let workspaceRecord: WorkspaceRecord;
  try {
    workspaceRecord = await workspace.prepare(
      input.name,
      input.workspace,
      core.options.coordinatorCwd,
    );
  } catch (error) {
    await roster.remove(input.name).catch(() => undefined);
    throw error;
  }

  let session: AgentSession;
  try {
    session = await startWorkerSession(core.sessions, {
      cwd: workspaceRecord.path,
      model,
      worker: {
        name: input.name,
        role: input.role,
        channels: input.channels,
        spawner: input.caller,
        workspace: { mode: workspaceRecord.mode, path: workspaceRecord.path },
      },
      forkFrom: input.forkFrom,
    });
  } catch (error) {
    const cleaned = await workspace.cleanup(input.name, workspaceRecord);
    // A workspace this rollback could not remove is still registered in its parent repository, and
    // this row is the only record of that registration: the spawn keeps it as a killed member with
    // its cleanup outstanding, the pair `kill` writes, so a quit or the open-time retry can still
    // prune it. A removal that finished leaves nothing to name, so the row goes as it always has.
    if (cleaned.status === "cleanup_pending") {
      await roster
        .update(input.name, {
          state: "killed",
          workspaceRecord: { ...workspaceRecord, cleanupPending: true },
        })
        .catch(() => undefined);
    } else {
      await roster.remove(input.name).catch(() => undefined);
    }
    throw new SwarmError(
      `worker "${input.name}" could not start a session: ${detail(error)}`,
      error,
    );
  }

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
  live.unsubscribe = core.observe(input.name, session);
  state.live.set(input.name, live);

  // A batch creates its sessions concurrently, so the brief waits for its turn: waiting here is
  // what keeps the board's cross-name seq order — and the seqs `swarm(add)` reports back — the
  // input order the sequential spawn produced, without serializing the whole spawn.
  await input.briefOrder?.turn;

  // The spawn owns its session and workspace only until the row reads `working`. A kill can enter
  // that window: it marks this live entry before it awaits anything, disposes the session, drops
  // the entry, and writes `killed` — but the row carried no workspace record yet, so it cannot
  // remove the workspace this call prepared. Both are undone here, by the call that created them.
  const abandon = async (): Promise<never> => {
    // `live.disposed` is the one flag a kill and this undo share, so the session is disposed
    // exactly once: a session the kill took is left alone, and a session this undo takes is gone
    // from `state.live` before the kill looks for it.
    if (!live.disposed) {
      live.disposed = true;
      live.unsubscribe();
      if (state.live.get(input.name) === live) state.live.delete(input.name);
      await session.abort().catch(() => undefined);
      session.dispose();
    }
    const cleanup = await workspace.cleanup(input.name, workspaceRecord);
    const pending = cleanup.status === "cleanup_pending" ? `; ${cleanup.warning}` : "";
    throw new SwarmError(`worker "${input.name}" was killed while starting${pending}`);
  };

  // The row is the authority on whether this member is still alive, and the live entry adds the
  // one signal the row cannot show yet: a kill queues its `killed` write behind the writes this
  // spawn is still making, so a row that still reads `spawning` beside a taken entry is already a
  // killed member. A row that has moved on to `waiting` is not a kill — a mention can wake a
  // spawning member's session before its brief — so only `killed` and a taken entry undo.
  const stillLive = (): boolean => {
    if (live.disposed) return false;
    const current = roster.get(input.name);
    return current !== undefined && current.state !== "killed";
  };

  // A member a kill already took is given no brief at all.
  if (!stillLive()) await abandon();

  // The brief is posted while the row still reads `spawning`, which is the state the post
  // observer skips: the spawn's own dispatch below is the brief's one delivery, and a row that
  // already read `working` would let the observer hand the same brief over a second time. The
  // row then becomes `working` in one write that also records the session file and the workspace,
  // and `dispatch` below finds it already `working` and writes nothing: two durable states, one
  // write each, is the whole cost of a spawn's own roster.
  const receipt = await board.postMessage({
    member: input.caller,
    text: `@${input.name} ${input.brief}`.trimEnd(),
  });

  // The turn covers this spawn's brief append, so the names after it cannot append a brief between
  // this one and the seq this spawn reports, and the board's seq order is the batch's input order.
  releaseTurn();

  // The brief is durable, so this is the last point the window can be abandoned from: a spawn
  // that published `working` over a `killed` row would resurrect a member whose session and
  // workspace are already gone.
  if (!stillLive()) await abandon();

  await roster.update(input.name, {
    state: "working",
    sessionFile: session.sessionFile ?? null,
    workspaceRecord,
  });

  // Publishing above is not the last word on the row: a kill that began just before it queues its
  // `killed` write behind that `working` write, so the row is re-read instead of trusted, and a
  // spawn whose member is no longer live never reports one.
  if (!stillLive()) await abandon();

  // Queue any mention that arrived while this worker was still spawning (before its brief).
  const window = board.wait({ member: input.name, since: spawnStartSeq, mentionsOnly: true });
  board.unregisterWait(input.name);
  if (window.status === "unread") {
    const earlier = window.posts.filter((post) => post.seq < receipt.seq);
    if (earlier.length > 0) live.pending.push(...earlier);
  }

  await core.dispatch(input.name, input.brief);

  return {
    name: input.name,
    state: "working",
    model: input.model,
    channels: [...input.channels],
    sessionFile: session.sessionFile ?? null,
    workspaceRecord,
    briefSeq: receipt.seq,
    briefWarnings: [...receipt.warnings],
  };
}
