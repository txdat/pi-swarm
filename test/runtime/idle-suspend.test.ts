import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  readBoardFile,
  row,
  type SpawnHarness,
  type SpawnSessionRequest,
  waitFor,
} from "./spawn-fixture.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One member's row in the board's roster view, parked point and mode included. */
const boardRow = (harness: SpawnHarness, name: string) => {
  const status = harness.board.readBoard({ member: "coordinator", status: true });
  if (status.kind !== "roster") throw new Error("the board did not report a roster");
  const found = status.members.find((member) => member.name === name);
  if (found === undefined) throw new Error(`no board row for "${name}"`);
  return found;
};

// Folded in: the idle monitor, the unconfigured timeout, `idleTimeoutMs: 0`, the session with no
// file, and the failed turn the recovery returns to `waiting` — the obligations that have no missing
// behavior of their own to fail on at the review base.
test("a worker idle past the timeout is suspended and keeps its session file", async (t) => {
  const suspended = await createSpawnHarness({ idleTimeoutMs: 20 });
  t.after(suspended.cleanup);
  const defaults = await createSpawnHarness();
  t.after(defaults.cleanup);
  const disabled = await createSpawnHarness({ idleTimeoutMs: 0 });
  t.after(disabled.cleanup);
  const fileless = await createSpawnHarness({
    idleTimeoutMs: 20,
    createSession: async (request: SpawnSessionRequest) => {
      const result = await createAgentSession(request.options);
      // The shape of a host's session factory without a durable session: no file to reopen.
      Object.defineProperty(result.session, "sessionFile", { value: undefined });
      return result;
    },
  });
  t.after(fileless.cleanup);
  const failed = await createSpawnHarness({ idleTimeoutMs: 20 });
  t.after(failed.cleanup);

  suspended.respond([
    fauxAssistantMessage("watching"),
    fauxAssistantMessage("acknowledged"),
    fauxAssistantMessage("ticked"),
  ]);
  // The monitor goes first, so its brief is seq 1 and the worker's own brief is the newest post of
  // the swarm — which is what makes the park the suspension arms (seq 2) independent of timing.
  await addWorker(suspended, { name: "monitor", brief: "watch the swarm" });
  await idle(suspended, "monitor");
  await awaitRow(suspended, "monitor", (member) => member.state === "waiting");
  await addWorker(suspended, { name: "w1", brief: "work" });
  await idle(suspended, "w1");
  await awaitRow(suspended, "w1", (member) => member.state === "waiting");
  const liveRow = suspended.roster.get("w1");
  assert.ok(liveRow !== undefined);
  const stopped = await waitFor(
    () => row(suspended, "w1"),
    (member) => member.state === "stopped",
    "the suspended row",
  );

  assert.equal(stopped.model, "faux/faux-1");
  // The worker's own brief is the newest post it could see, so its fresh park sits there.
  assert.equal(stopped.parkedOn, 2);
  const stoppedRow = suspended.roster.get("w1");
  assert.ok(stoppedRow !== undefined);
  const sessionFile = suspended.sessions.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");
  assert.equal(stoppedRow.sessionFile, sessionFile);
  assert.equal(suspended.runtime.sessionFile("w1"), sessionFile);
  assert.deepEqual(stoppedRow.workspaceRecord, liveRow.workspaceRecord);
  assert.equal(stoppedRow.workspaceRecord?.path, suspended.repo);
  assert.equal(suspended.runtime.isLive("w1"), false);
  assert.deepEqual(suspended.sessionCreations, ["monitor", "w1"]);

  const parked = boardRow(suspended, "w1");
  assert.equal(parked.parkedOn, 2);
  assert.equal(parked.parkedMode, "mentions");
  const posts = await readBoardFile(suspended.swarmDir);
  assert.equal(posts.length, 2);
  assert.deepEqual(
    posts.map((post) => post.mentions),
    [["monitor"], ["w1"]],
  );

  // Five times the configured timeout: the monitor's own deadline has long passed by now.
  await sleep(100);
  assert.equal((await row(suspended, "monitor")).state, "waiting");
  assert.equal(suspended.runtime.isLive("monitor"), true);
  assert.equal(await suspended.runtime.tickMonitor("monitor", "[tick] check the board"), true);
  assert.equal(suspended.prompts.get("monitor")?.at(-1)?.text, "[tick] check the board");
  assert.deepEqual(suspended.sessionCreations, ["monitor", "w1"]);
  assert.equal((await row(suspended, "coordinator")).state, "working");
  assert.equal(suspended.sessions.has("coordinator"), false);

  for (const unconfigured of [defaults, disabled]) {
    unconfigured.respond([fauxAssistantMessage("acknowledged")]);
    await addWorker(unconfigured, { name: "w1", brief: "work" });
    await idle(unconfigured, "w1");
    const asleep = await awaitRow(unconfigured, "w1", (member) => member.state === "waiting");
    await sleep(100);

    const settled = await row(unconfigured, "w1");
    assert.equal(settled.state, "waiting");
    assert.equal(settled.parkedOn, asleep.parkedOn);
    assert.equal(unconfigured.runtime.isLive("w1"), true);
    assert.deepEqual(unconfigured.sessionCreations, ["w1"]);
  }

  fileless.respond([fauxAssistantMessage("acknowledged")]);
  await addWorker(fileless, { name: "w1", brief: "work" });
  await awaitRow(fileless, "w1", (member) => member.state === "waiting");
  const writesAtSettle = fileless.rosterUpdates.length;
  await sleep(100);

  const filelessRow = fileless.roster.get("w1");
  assert.ok(filelessRow !== undefined);
  assert.equal(filelessRow.state, "waiting");
  assert.equal(filelessRow.sessionFile, null);
  assert.equal(fileless.runtime.isLive("w1"), true);
  assert.equal(fileless.runtime.sessionFile("w1"), undefined);
  assert.deepEqual(fileless.rosterUpdates.slice(writesAtSettle), []);

  failed.respond([
    () => {
      throw new Error("quota exhausted");
    },
    fauxAssistantMessage("acknowledged"),
  ]);
  await addWorker(failed, { name: "w1", brief: "work" });
  await idle(failed, "w1");
  // The recovery's own row, not a settle's: `waiting` with no park of the member's own.
  await awaitRow(failed, "w1", (member) => member.state === "waiting" && member.parkedOn === null);
  const failedSuspension = await waitFor(
    () => row(failed, "w1"),
    (member) => member.state === "stopped",
    "the failed worker's suspension",
  );
  assert.equal(failed.runtime.isLive("w1"), false);
  assert.deepEqual(failed.sessionCreations, ["w1"]);
  // The recovery's notice is seq 2, so that is where the failure leaves the member's park.
  assert.equal(failedSuspension.parkedOn, 2);
  const failedPosts = await readBoardFile(failed.swarmDir);
  assert.equal(failedPosts.length, 2);
  assert.match(failedPosts[1].text, /failed and is waiting: quota exhausted/);
});

test("a suspended worker frees its live-worker slot", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 1, idleTimeoutMs: 600 });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await assert.rejects(
    addWorker(harness, { name: "w2", brief: "work" }),
    /cannot add 1 worker: 1 live \(maxLiveWorkers 1\)/,
  );
  assert.equal(harness.sessions.has("w2"), false);

  await awaitRow(harness, "w1", (member) => member.state === "stopped");
  const added = await addWorker(harness, { name: "w2", brief: "work" });

  assert.deepEqual(
    added.members.map((member) => ({ name: member.name, state: member.state })),
    [{ name: "w2", state: "working" }],
  );
  assert.equal(harness.roster.get("w1")?.state, "stopped");
  // The spawn writes `working` before it returns, so the row is read here without a wait.
  assert.equal(harness.roster.get("w2")?.state, "working");
  assert.deepEqual(harness.sessionCreations, ["w1", "w2"]);
  await idle(harness, "w2");
});

// Folded in: the kill and the shutdown, which a pending suspension must leave untouched.
test("a timeout that elapses during a turn suspends nothing", async (t) => {
  const streaming = await createSpawnHarness({ idleTimeoutMs: 400 });
  t.after(streaming.cleanup);
  const teardown = await createSpawnHarness({ idleTimeoutMs: 200 });
  t.after(teardown.cleanup);

  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  streaming.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
    async () => {
      await held;
      return fauxAssistantMessage("go on done");
    },
  ]);
  teardown.respond([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

  await addWorker(streaming, { name: "w1", brief: "work" });
  await idle(streaming, "w1");
  await awaitRow(streaming, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  // The mention hands the worker's own park over, so its next turn starts on the held response.
  await streaming.runtime.post("coordinator", "@w1 go on");
  await awaitRow(streaming, "w1", (member) => member.state === "working");
  await sleep(800);
  // Read while the turn is still held: the in-flight prompt is what a suspension must not take.
  assert.equal((await row(streaming, "w1")).state, "working");
  assert.equal(streaming.runtime.isLive("w1"), true);
  assert.deepEqual(streaming.sessionCreations, ["w1"]);
  assert.deepEqual(
    streaming.prompts.get("w1")?.map((entry) => entry.text),
    ["work", "#2 coordinator in main: @w1 go on"],
  );

  release();
  await idle(streaming, "w1");
  await awaitRow(streaming, "w1", (member) => member.state === "waiting");
  assert.deepEqual(
    streaming.prompts.get("w1")?.map((entry) => entry.text),
    ["work", "#2 coordinator in main: @w1 go on"],
  );
  assert.deepEqual(streaming.sessionCreations, ["w1"]);

  // The wake consumed the worker's park, so the suspension arms a fresh one at its visible head.
  const suspended = await waitFor(
    () => row(streaming, "w1"),
    (member) => member.state === "stopped",
    "the later suspension",
  );
  assert.equal(suspended.parkedOn, 2);
  assert.deepEqual(streaming.sessionCreations, ["w1"]);

  await addWorker(teardown, { name: "w1", brief: "work" });
  await idle(teardown, "w1");
  await awaitRow(teardown, "w1", (member) => member.state === "waiting");

  await teardown.orchestrator.kill("coordinator", "w1");
  const afterKill = {
    writes: teardown.rosterUpdates.length,
    posts: (await readBoardFile(teardown.swarmDir)).length,
  };
  assert.equal(teardown.roster.get("w1")?.state, "killed");
  assert.equal(teardown.runtime.isLive("w1"), false);
  assert.equal((await teardown.orchestrator.status("coordinator")).killedCount, 1);

  // Past the deadline the timer armed for the `waiting` row held: the kill cleared it.
  await sleep(250);
  assert.equal(teardown.roster.get("w1")?.state, "killed");
  assert.equal(teardown.rosterUpdates.length, afterKill.writes);
  assert.equal((await readBoardFile(teardown.swarmDir)).length, afterKill.posts);

  await addWorker(teardown, { name: "w2", brief: "work" });
  await idle(teardown, "w2");
  await awaitRow(teardown, "w2", (member) => member.state === "waiting");
  await teardown.runtime.shutdown(200);
  assert.equal(teardown.roster.get("w2")?.state, "stopped");
  assert.equal(teardown.runtime.isLive("w2"), false);
  const afterShutdown = {
    writes: teardown.rosterUpdates.length,
    posts: (await readBoardFile(teardown.swarmDir)).length,
  };

  await sleep(250);
  assert.equal(teardown.rosterUpdates.length, afterShutdown.writes);
  assert.equal((await readBoardFile(teardown.swarmDir)).length, afterShutdown.posts);
});

test("a suspension keeps the park and mode the worker set for itself", async (t) => {
  const harness = await createSpawnHarness({ idleTimeoutMs: 200 });
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
    fauxAssistantMessage("parked for anything"),
  ]);

  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  const suspended = await waitFor(
    () => row(harness, "w1"),
    (member) => member.state === "stopped",
    "the suspended row",
  );
  assert.equal(suspended.parkedOn, 1);
  const parked = boardRow(harness, "w1");
  assert.equal(parked.parkedOn, 1);
  assert.equal(parked.parkedMode, "anything");
  assert.equal(harness.roster.get("w1")?.parkedOn, 1);
  assert.equal(harness.runtime.isLive("w1"), false);
  assert.deepEqual(harness.sessionCreations, ["w1"]);
});

test("a mention landing inside the suspension's state write leaves the worker live", async (t) => {
  const harness = await createSpawnHarness({ idleTimeoutMs: 600 });
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage("first turn done"),
    fauxAssistantMessage("late mention handled"),
    fauxAssistantMessage("second mention handled"),
  ]);

  await addWorker(harness, { name: "w1", brief: "work" });
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  // The first `stopped` write of `w1` is the suspension's. Holding it in this wrapper lets a
  // mention land and its turn settle before the write reaches the store, so that write is the last
  // one before the re-verification and every busy predicate is clear again by then.
  const update = harness.roster.update.bind(harness.roster);
  let fired = false;
  let stoppedLanded = false;
  harness.roster.update = async (name, patch) => {
    if (!fired && name === "w1" && patch.state === "stopped") {
      fired = true;
      await harness.runtime.post("coordinator", "@w1 late");
      await waitFor(
        () => harness.prompts.get("w1") ?? [],
        (dispatched) => dispatched.length === 2,
        "the late turn's prompt",
      );
      await idle(harness, "w1");
      await awaitRow(harness, "w1", (member) => member.state === "waiting");
      const stopped = await update(name, patch);
      stoppedLanded = true;
      return stopped;
    }
    return update(name, patch);
  };

  await waitFor(
    () => stoppedLanded,
    (landed) => landed,
    "the suspension's stopped write",
  );
  // That write left the row `stopped` over a live member, so only the repair owes a `waiting` one.
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "waiting",
    "the repaired row",
  );

  // The park a `swarm_wait({ since: 2 })` would leave, armed here so the second mention has a route.
  await harness.runtime.wait("w1", 2);
  await harness.runtime.post("coordinator", "@w1 still there");
  await waitFor(
    () => harness.prompts.get("w1") ?? [],
    (dispatched) => dispatched.length === 3,
    "the second mention's prompt",
  );
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  assert.equal(fired, true);
  assert.equal(harness.roster.get("w1")?.state, "waiting");
  assert.equal(harness.runtime.isLive("w1"), true);
  assert.deepEqual(harness.sessionCreations, ["w1"]);
  assert.deepEqual(
    harness.prompts.get("w1")?.map((entry) => entry.text),
    ["work", "#2 coordinator in main: @w1 late", "#3 coordinator in main: @w1 still there"],
  );
  assert.equal((await row(harness, "w1")).state, "waiting");
});
