import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { COORDINATOR, detail, MAIN_CHANNEL, type RuntimeCore } from "./worker-core.ts";
import { armIdleTimeout, clearIdleTimeout } from "./worker-idle.ts";
import { flushWakes } from "./worker-wake.ts";

interface StartedSignal {
  promise: Promise<void>;
  resolve: () => void;
}

const started = (): StartedSignal => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/**
 * Subscribe the runtime to one session's events. The handler runs detached from the SDK's emit, so
 * it is tracked here (teardown awaits it) and its failure is reported to the swarm: a rejected
 * promise nothing holds would end the host process, and the row it could not write is state a
 * member's spawner can act on.
 */
export function observe(core: RuntimeCore, name: string, session: AgentSession): () => void {
  return session.subscribe((event) => {
    const handler = onEvent(core, name, event).then(
      () => undefined,
      (error: unknown) => reportHandlerFailure(core, name, error),
    );
    core.state.handlers.add(handler);
    void handler.then(() => core.state.handlers.delete(handler));
  });
}

/** Report a session event handler that could not finish, without failing on the report too. */
function reportHandlerFailure(core: RuntimeCore, name: string, error: unknown): Promise<void> {
  return report(
    core,
    name,
    `worker "${name}" left a session event's writes unwritten: ${detail(error)}`,
  ).catch(() => undefined);
}

/** Wait for every session event handler still running, including any it starts while waiting. */
export async function settleHandlers(core: RuntimeCore): Promise<void> {
  while (core.state.handlers.size > 0) await Promise.allSettled([...core.state.handlers]);
}

/**
 * Record that `name` is taking a turn. A spawn writes the member's `working` row, with its session
 * file and workspace record, right before it dispatches the brief, so repeating that row here
 * would be a second durable write of a state the file already holds. The write stays for every
 * dispatcher whose row reads otherwise — a hand-over from a parked member, a model-switch notice,
 * and a monitor tick — where the change to `working` is the transition both tables report. The row
 * is read and written with no await between them, so no other mutation can slip in between.
 *
 * `dispatch` always awaits this call, even when it writes nothing: the SDK defers a prompt issued
 * while it is emitting `agent_settled` and issues it once more after that emit, so a turn started
 * by that listener must not be handed over before the emit returns.
 */
async function markWorking(core: RuntimeCore, name: string): Promise<void> {
  if (core.roster.get(name)?.state === "working") return;
  await core.roster.update(name, { state: "working" });
}

/**
 * Dispatch one turn. The spawn resolves once the run is accepted (its `preflightResult`) rather
 * than when the whole turn finishes, so a slow model never holds the spawn open; a prompt that
 * never starts is a failed turn, not a failed spawn.
 */
export async function dispatch(core: RuntimeCore, name: string, text: string): Promise<void> {
  const live = core.state.live.get(name);
  if (live === undefined || live.disposed) return;
  // Every turn starts here — a brief, a wake, a revival, a model switch — so cancelling the idle
  // deadline here is what keeps a pending suspension from disposing a member that just took work,
  // and the counter is what the suspension reads if that turn also settles inside its window.
  clearIdleTimeout(live);
  live.turns += 1;
  live.dispatching = true;
  await markWorking(core, name);
  const signal = started();
  try {
    live.session
      .prompt(text, {
        expandPromptTemplates: false,
        preflightResult: () => signal.resolve(),
      })
      .catch((error: unknown) => {
        signal.resolve();
        void failWorker(core, name, detail(error));
      });
    await signal.promise;
  } finally {
    live.dispatching = false;
  }
}

async function onEvent(
  core: RuntimeCore,
  name: string,
  event: AgentSessionEvent,
): Promise<void> {
  if (event.type === "agent_end") {
    // The turn's error arrives as the last assistant message, not as a rejected prompt, so the
    // marker is recorded here and acted on at the settle boundary that always follows it.
    const last = [...event.messages].reverse().find((message) => message.role === "assistant");
    if (last?.stopReason === "error" && !event.willRetry) {
      const live = core.state.live.get(name);
      if (live !== undefined && !live.disposed) {
        live.failure = last.errorMessage ?? "the turn failed";
      }
    }
    return;
  }
  if (event.type !== "agent_settled") return;

  const live = core.state.live.get(name);
  if (live === undefined || live.disposed) return;
  if (live.failure !== null) {
    const failure = live.failure;
    live.failure = null;
    await failWorker(core, name, failure);
    return;
  }
  if (live.pending.length > 0) {
    await flushWakes(core, name);
    return;
  }
  // `agent_settled` clears the session's run flag before it emits the event, and the emit awaits
  // extension handlers, so a wake can start a new turn before this listener runs. A late settle
  // must not overwrite that turn's `working` with `waiting`: the worker is busy again.
  if (live.dispatching || live.session.isStreaming) return;
  await core.roster.update(name, { state: "waiting" });
  // The row is the idle state this deadline is measured from; a member that took work again in
  // the meantime is refused by the arm's own re-check.
  armIdleTimeout(core, name);
}

/** Return a failed worker to `waiting` and tell the member responsible for it. */
async function failWorker(core: RuntimeCore, name: string, message: string): Promise<void> {
  const live = core.state.live.get(name);
  if (live === undefined || live.disposed || live.failing) return;
  live.failing = true;
  try {
    await live.session.abort().catch(() => undefined);
    await live.session.waitForIdle().catch(() => undefined);
    if (live.disposed) return;
    await core.roster.update(name, { state: "waiting" });
    await report(core, name, `worker "${name}" failed and is waiting: ${message}`);
  } finally {
    live.failing = false;
  }
  // Every recovery ends `waiting` with the posts it was handed already recorded as read, and the
  // flush belongs here rather than at a trigger: the two entry points differ — a failed settle,
  // and a prompt that never started, where no settle follows to flush at — while what owes the
  // prompt is the recovery itself. Running after the abort and after `failing` is cleared is what
  // makes it safe: a post handed over mid-abort was refused by `flushWakes` and is still queued
  // here, so it is prompted once, after the failed turn, instead of into it. A disposed or
  // streaming session and an empty queue are refused, and `flushWakes` splices `pending` before
  // it prompts, so a failure of the flushed turn hands the next recovery nothing and cannot loop.
  await flushWakes(core, name);
  // A recovered member is idle again once its queued wakes are prompted, so this is where its idle
  // deadline is measured from; the arm refuses a member the flush left streaming or holding more.
  armIdleTimeout(core, name);
}

/**
 * Post a problem with `name` for the member that can act on it. A killed spawner can no longer
 * act, so its own spawner (the coordinator at depth 1) is the surviving member that can switch
 * the model or otherwise recover.
 */
export async function report(core: RuntimeCore, name: string, text: string): Promise<void> {
  const member = core.roster.get(name);
  const spawner = member?.spawner ?? null;
  const target =
    spawner === null || core.roster.get(spawner)?.state === "killed" ? COORDINATOR : spawner;
  await core.board.postMessage({
    member: name,
    text: `@${target} ${text}`,
    channel: member?.channels[0] ?? MAIN_CHANNEL,
  });
}
