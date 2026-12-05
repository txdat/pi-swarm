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

/** How many roster writes the harness recorded for one member. */
const writeCount = (harness: SpawnHarness, name: string): number =>
  harness.rosterUpdates.filter((written) => written === name).length;

test("a worker idle past the timeout is suspended and keeps its session file", async (t) => {
  const harness = await createSpawnHarness({ idleTimeoutMs: 20 });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const liveRow = harness.roster.get("w1");
  assert.ok(liveRow !== undefined);
  const suspended = await waitFor(
    () => row(harness, "w1"),
    (member) => member.state === "stopped",
    "the suspended row",
  );

  assert.equal(suspended.model, "faux/faux-1");
  // The brief is the newest post the worker could see, so the park the suspension arms sits there.
  assert.equal(suspended.parkedOn, 1);
  const stoppedRow = harness.roster.get("w1");
  assert.ok(stoppedRow !== undefined);
  const sessionFile = harness.sessions.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");
  assert.equal(stoppedRow.sessionFile, sessionFile);
  assert.equal(harness.runtime.sessionFile("w1"), sessionFile);
  assert.deepEqual(stoppedRow.workspaceRecord, liveRow.workspaceRecord);
  assert.equal(stoppedRow.workspaceRecord?.path, harness.repo);
  assert.equal(harness.runtime.isLive("w1"), false);
  assert.deepEqual(harness.sessionCreations, ["w1"]);

  const parked = boardRow(harness, "w1");
  assert.equal(parked.parkedOn, 1);
  assert.equal(parked.parkedMode, "mentions");
  const posts = await readBoardFile(harness.swarmDir);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].mentions, ["w1"]);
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

test("a timeout that elapses during a turn suspends nothing", async (t) => {
  const harness = await createSpawnHarness({ idleTimeoutMs: 400 });
  t.after(harness.cleanup);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
    async () => {
      await held;
      return fauxAssistantMessage("go on done");
    },
  ]);

  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  // The mention hands the worker's own park over, so its next turn starts on the held response.
  await harness.runtime.post("coordinator", "@w1 go on");
  await awaitRow(harness, "w1", (member) => member.state === "working");
  await sleep(800);
  assert.equal((await row(harness, "w1")).state, "working");
  assert.equal(harness.runtime.isLive("w1"), true);
  assert.deepEqual(harness.sessionCreations, ["w1"]);

  release();
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.deepEqual(
    harness.prompts.get("w1")?.map((entry) => entry.text),
    ["work", "#2 coordinator in main: @w1 go on"],
  );
  assert.deepEqual(harness.sessionCreations, ["w1"]);

  // The wake consumed the worker's park, so the suspension arms a fresh one at its visible head.
  const suspended = await waitFor(
    () => row(harness, "w1"),
    (member) => member.state === "stopped",
    "the later suspension",
  );
  assert.equal(suspended.parkedOn, 2);
  assert.deepEqual(harness.sessionCreations, ["w1"]);
});

test("an idle monitor is never suspended", async (t) => {
  const harness = await createSpawnHarness({ idleTimeoutMs: 20 });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("watching"), fauxAssistantMessage("ticked")]);

  await addWorker(harness, { name: "mon", role: "monitor", brief: "watch the swarm" });
  await idle(harness, "mon");
  await awaitRow(harness, "mon", (member) => member.state === "waiting");
  await sleep(100);

  assert.equal((await row(harness, "mon")).state, "waiting");
  assert.equal(harness.runtime.isLive("mon"), true);
  assert.equal(await harness.runtime.tickMonitor("mon", "[tick] check the board"), true);
  assert.equal(harness.prompts.get("mon")?.at(-1)?.text, "[tick] check the board");
  assert.deepEqual(harness.sessionCreations, ["mon"]);
  assert.equal((await row(harness, "coordinator")).state, "working");
  assert.equal(harness.sessions.has("coordinator"), false);
});

test("kill and shutdown are unaffected by a pending suspension", async (t) => {
  const harness = await createSpawnHarness({ idleTimeoutMs: 200 });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.orchestrator.kill("coordinator", "w1");
  const afterKill = {
    writes: harness.rosterUpdates.length,
    posts: (await readBoardFile(harness.swarmDir)).length,
  };
  assert.equal(harness.roster.get("w1")?.state, "killed");
  assert.equal(harness.runtime.isLive("w1"), false);
  assert.equal((await harness.orchestrator.status("coordinator")).killedCount, 1);

  // Past the deadline the timer armed for the `waiting` row held: it was cleared by the kill.
  await sleep(250);
  assert.equal(harness.roster.get("w1")?.state, "killed");
  assert.equal(harness.rosterUpdates.length, afterKill.writes);
  assert.equal((await readBoardFile(harness.swarmDir)).length, afterKill.posts);

  await addWorker(harness, { name: "w2", brief: "work" });
  await idle(harness, "w2");
  await awaitRow(harness, "w2", (member) => member.state === "waiting");
  await harness.runtime.shutdown(200);
  assert.equal(harness.roster.get("w2")?.state, "stopped");
  assert.equal(harness.runtime.isLive("w2"), false);
  const afterShutdown = {
    writes: harness.rosterUpdates.length,
    posts: (await readBoardFile(harness.swarmDir)).length,
  };

  await sleep(250);
  assert.equal(harness.rosterUpdates.length, afterShutdown.writes);
  assert.equal((await readBoardFile(harness.swarmDir)).length, afterShutdown.posts);
});

test("the default and 0 never suspend a worker", async (t) => {
  const defaults = await createSpawnHarness();
  t.after(defaults.cleanup);
  const disabled = await createSpawnHarness({ idleTimeoutMs: 0 });
  t.after(disabled.cleanup);

  for (const harness of [defaults, disabled]) {
    harness.respond([fauxAssistantMessage("acknowledged")]);
    await addWorker(harness, { name: "w1", brief: "work" });
    await idle(harness, "w1");
    const asleep = await awaitRow(harness, "w1", (member) => member.state === "waiting");
    await sleep(100);

    const settled = await row(harness, "w1");
    assert.equal(settled.state, "waiting");
    assert.equal(settled.parkedOn, asleep.parkedOn);
    assert.equal(harness.runtime.isLive("w1"), true);
    assert.deepEqual(harness.sessionCreations, ["w1"]);
  }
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
  let writesBeforeStop = 0;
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
      writesBeforeStop = writeCount(harness, "w1");
    }
    return update(name, patch);
  };

  await waitFor(
    () => fired,
    (reached) => reached,
    "the suspension's stopped write",
  );
  // The suspension's own write and the repair it owes are the next two writes of the member.
  await waitFor(
    () => writeCount(harness, "w1"),
    (count) => count >= writesBeforeStop + 2,
    "the repair after the suspension",
  );
  assert.equal(harness.roster.get("w1")?.state, "waiting");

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

test("a worker whose session reports no file is not suspended", async (t) => {
  const harness = await createSpawnHarness({
    idleTimeoutMs: 20,
    createSession: async (request: SpawnSessionRequest) => {
      const result = await createAgentSession(request.options);
      // The shape of a host's session factory without a durable session: no file to reopen.
      Object.defineProperty(result.session, "sessionFile", { value: undefined });
      return result;
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  await addWorker(harness, { name: "w1", brief: "work" });
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const writesAtSettle = harness.rosterUpdates.length;
  // Five times the configured timeout: a suspension that could run would have written by now.
  await sleep(100);

  const member = harness.roster.get("w1");
  assert.ok(member !== undefined);
  assert.equal(member.state, "waiting");
  assert.equal(member.sessionFile, null);
  assert.equal(harness.runtime.isLive("w1"), true);
  assert.equal(harness.runtime.sessionFile("w1"), undefined);
  assert.deepEqual(harness.rosterUpdates.slice(writesAtSettle), []);
});
