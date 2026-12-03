import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  readBoardFile,
  row,
  transcriptText,
  waitFor,
} from "./spawn-fixture.ts";

/** Dispose every live session and mark the workers stopped, as a reload does. */
const reload = async (
  harness: Awaited<ReturnType<typeof createSpawnHarness>>,
  names: readonly string[],
): Promise<void> => {
  await harness.runtime.dispose();
  for (const name of names) await harness.roster.update(name, { state: "stopped" });
};

test("a stopped worker revives from its session file with its history and the wake post", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("the first turn is done"),
  ]);
  await addWorker(harness, { name: "w1", brief: "remember the plan" });
  await idle(harness, "w1");
  const parked = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );
  const firstSession = harness.sessions.get("w1");
  assert.ok(firstSession !== undefined);
  const sessionFile = harness.roster.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");

  await reload(harness, ["w1"]);
  assert.equal((await row(harness, "w1")).state, "stopped");
  // The park subscription a restored swarm re-registers before the mention arrives.
  const parkedSince = parked.parkedOn ?? 0;
  assert.equal(harness.board.wait({ member: "w1", since: parkedSince }).status, "parked");

  harness.respond([fauxAssistantMessage("back on the plan")]);
  const receipt = await harness.runtime.post("coordinator", "@w1 resume the plan");
  assert.deepEqual(receipt.warnings, []);
  const revived = await waitFor(
    () => harness.sessions.get("w1") !== firstSession,
    (reopened) => reopened,
    "the revived session",
  );
  assert.ok(revived);
  const reopened = harness.sessions.get("w1");
  assert.ok(reopened !== undefined && reopened !== firstSession);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  assert.equal(reopened.sessionFile, sessionFile);
  // The conversation continues where the stopped session left it (SC-3).
  assert.deepEqual(transcriptText(reopened, "user"), [
    "remember the plan",
    "#2 coordinator in main: @w1 resume the plan",
  ]);
  assert.deepEqual(transcriptText(reopened, "assistant"), [
    "the first turn is done",
    "back on the plan",
  ]);

  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].text, /^#\d+ coordinator in main: @w1 resume the plan$/);
  assert.equal(
    (dispatched[0].options as { expandPromptTemplates?: boolean }).expandPromptTemplates,
    false,
  );
  assert.equal((await row(harness, "w1")).parkedOn, null);
});

test("a mention of a stopped worker that cannot be revived notifies the swarm", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  const parked = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );

  await reload(harness, ["w1"]);
  // The catalogue no longer offers the model this member runs on.
  await harness.roster.update("w1", { model: "gone/model" });
  assert.equal(harness.board.wait({ member: "w1", since: parked.parkedOn ?? 0 }).status, "parked");

  await harness.runtime.post("coordinator", "@w1 are you there?");
  const notice = await waitFor(
    () => readBoardFile(harness.swarmDir).then((posts) => posts.at(-1)),
    (post) => post?.text.includes("could not be revived") === true,
    "the revival notice",
  );
  assert.ok(notice !== undefined);
  assert.deepEqual(notice.mentions, ["coordinator"]);
  assert.match(notice.text, /gone\/model/);
  assert.equal((await row(harness, "w1")).state, "stopped");
  assert.equal(harness.sessions.size, 1);
});

test("a revival past the live-worker cap is refused and retried once a slot is freed", async (t) => {
  // One slot, so a single live worker fills it while the stopped member waits for its mention.
  const harness = await createSpawnHarness({ maxLiveWorkers: 1 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
    fauxAssistantMessage("holding the slot"),
    fauxAssistantMessage("back on the plan"),
  ]);
  await addWorker(harness, { name: "w1", brief: "remember the plan" });
  await idle(harness, "w1");
  const parked = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );
  const firstSession = harness.sessions.get("w1");
  assert.ok(firstSession !== undefined);

  await reload(harness, ["w1"]);
  assert.equal(harness.board.wait({ member: "w1", since: parked.parkedOn ?? 0 }).status, "parked");
  // The cap is full again, so the mention has no slot to revive into.
  await addWorker(harness, { name: "w2", brief: "hold the slot" });
  await idle(harness, "w2");

  const mention = await harness.runtime.post("coordinator", "@w1 resume the plan");
  const notice = await waitFor(
    () => readBoardFile(harness.swarmDir).then((posts) => posts.at(-1)),
    (post) => post !== undefined && post.seq > mention.seq && post.mentions.includes("coordinator"),
    "the cap notice",
  );
  assert.ok(notice !== undefined);
  assert.match(notice.text, /1 live \(maxLiveWorkers 1\)/);
  assert.equal((await row(harness, "w1")).state, "stopped");
  assert.equal(harness.sessions.get("w1"), firstSession);

  // Freeing the slot lets the next mention revive the member from its own session file.
  await harness.orchestrator.kill("coordinator", "w2");
  await harness.runtime.post("coordinator", "@w1 the slot is free");
  const revived = await waitFor(
    () => harness.sessions.get("w1"),
    (reopened) => reopened !== undefined && reopened !== firstSession,
    "the revived session",
  );
  assert.ok(revived !== undefined);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.deepEqual(transcriptText(revived, "assistant"), ["parked", "back on the plan"]);
});

test("two mentions sharing one free slot open one revival and refuse the other", async (t) => {
  // One slot, so the two reopens a single post triggers cannot both take it.
  const harness = await createSpawnHarness({ maxLiveWorkers: 1 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 2 })]),
    fauxAssistantMessage("parked"),
    fauxAssistantMessage("awake"),
  ]);
  await addWorker(harness, { name: "w1", brief: "first" });
  await idle(harness, "w1");
  const first = await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await reload(harness, ["w1"]);
  await addWorker(harness, { name: "w2", brief: "second" });
  await idle(harness, "w2");
  const second = await awaitRow(harness, "w2", (member) => member.state === "waiting");
  await reload(harness, ["w2"]);

  // The restored subscriptions a reload leaves for both stopped members.
  assert.equal(harness.board.wait({ member: "w1", since: first.parkedOn ?? 0 }).status, "parked");
  assert.equal(
    harness.board.wait({ member: "w2", since: second.parkedOn ?? 0 }).status,
    "parked",
  );

  // One post mentions both, so both reopens pass the cap check before either writes its row.
  await harness.runtime.post("coordinator", "@w1 @w2 wake up");
  const notice = await waitFor(
    () => readBoardFile(harness.swarmDir).then((posts) => posts.at(-1)),
    (post) => post?.text.includes("was not revived") === true,
    "the cap notice",
  );
  assert.ok(notice !== undefined);
  assert.match(notice.text, /1 live \(maxLiveWorkers 1\)/);
  // The two spawns plus exactly one revival: the second reopen took no session.
  assert.deepEqual(harness.sessionCreations, ["w1", "w2", "w1"]);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal((await row(harness, "w2")).state, "stopped");
});
