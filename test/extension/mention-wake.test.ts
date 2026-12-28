import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  awaitSilentNotice,
  readBoardFile,
  toolResults,
  transcriptText,
  waitFor,
} from "../runtime/spawn-fixture.ts";
import {
  createExtensionHarness,
  type ExtensionHarness,
  type ExtensionInstance,
  type ParsedStatusRow,
  parsePost,
  parseStatus,
} from "./fixture.ts";

interface Receipt {
  seq: number;
  warnings: string[];
}

/** Initial brief prompt format sent to a worker on inherit workspace. */
const briefPrompt = (harness: ExtensionHarness, name: string, seq: number, text: string): string =>
  `You are "${name}" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#${seq} coordinator: ${text}`;

/** The prompts one member's sessions were dispatched, in dispatch order. */
const promptsFor = (harness: ExtensionHarness, name: string): string[] =>
  (harness.prompts.get(name) ?? []).map((entry) => entry.text);

/** One member's status row, as `read_board({ status: true })` reports it. */
const boardRow = async (instance: ExtensionInstance, name: string): Promise<ParsedStatusRow> => {
  const view = parseStatus(await instance.call("read_board", { status: true }));
  const row = view.members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no roster row for "${name}"`);
  return row;
};

/** How many times `needle` appears across a transcript's texts of one role. */
const countIn = (texts: readonly string[], needle: string): number =>
  texts.reduce((total, text) => total + text.split(needle).length - 1, 0);

const idleRow = (instance: ExtensionInstance, name: string): Promise<ParsedStatusRow> =>
  waitFor(
    () => boardRow(instance, name),
    (row) => row.state === "waiting",
    `the idle row of "${name}"`,
  );

const post = async (instance: ExtensionInstance, text: string): Promise<Receipt> =>
  parsePost(await instance.call("post_message", { text }));

/** Makes the idle `w1` post `word`, and waits until it is idle again. */
const relayThrough = async (
  harness: ExtensionHarness,
  instance: ExtensionInstance,
  word: string,
): Promise<void> => {
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: word })]),
    fauxAssistantMessage("sent"),
  ]);
  await post(instance, `@w1 say ${word}`);
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((entry) => entry.member === "w1" && entry.text === word),
    `the "${word}" post`,
  );
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");
};

test("a mention wakes a live worker that ended its turn without parking", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first job done")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "do the first job",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");

  const idle = await idleRow(instance, "w1");
  assert.equal(idle.readSeq, 1);
  assert.equal(idle.parkedOn, 1);
  assert.deepEqual(promptsFor(harness, "w1"), [briefPrompt(harness, "w1", 1, "do the first job")]);

  harness.respond([fauxAssistantMessage("second job done")]);
  const receipt = await post(instance, "@w1 do the second job");

  assert.deepEqual(receipt.warnings, []);
  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 2,
    "the wake prompt of the idle worker",
  );
  assert.deepEqual(promptsFor(harness, "w1"), [
    briefPrompt(harness, "w1", 1, "do the first job"),
    "#3 coordinator: @w1 do the second job",
  ]);
  await harness.sessionFor("w1").waitForIdle();

  const session = harness.sessionFor("w1");
  assert.equal(countIn(transcriptText(session, "user"), "do the second job"), 1);
  const taken = await waitFor(
    () => boardRow(instance, "w1"),
    (row) => row.state === "waiting" && row.readSeq >= 3,
    "the delivered row of the woken worker",
  );
  assert.equal(taken.parkedOn, taken.readSeq);
});

test("the post observer does not hand a post back to the member that wrote it", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // w1 parks itself, so no silent-worker notice reaches the coordinator.
  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", {})])]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  assert.deepEqual(instance.pi.sent, []);

  const receipt = await post(instance, "@coordinator @all stand down");

  assert.deepEqual(receipt.warnings, []);
  assert.deepEqual(instance.pi.sent, []);
  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 2,
    "the wake prompt of the idle worker",
  );
  assert.deepEqual(promptsFor(harness, "w1"), [
    briefPrompt(harness, "w1", 1, "work"),
    "#2 coordinator: @coordinator @all stand down",
  ]);
  await harness.sessionFor("w1").waitForIdle();
  assert.equal(promptsFor(harness, "w1").length, 2);
});

test("a parked worker is woken exactly once by a mention and the post counts as read", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })])]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "wait for work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  const parked = await waitFor(
    () => boardRow(instance, "w1"),
    (row) => row.state === "waiting" && row.parkedOn !== null,
    "the park of the waiting worker",
  );
  assert.ok(parked.parkedOn !== null);
  assert.equal(promptsFor(harness, "w1").length, 1);

  harness.respond([fauxAssistantMessage("continued")]);
  const receipt = await post(instance, "@w1 continue after the park");

  assert.deepEqual(receipt.warnings, []);
  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 2,
    "the single wake of the parked worker",
  );
  await harness.sessionFor("w1").waitForIdle();
  // The turn the wake started settles back to `waiting` with nothing queued, so a hand-over the
  // board's dispatch already made cannot still be sitting in `pending` for a second prompt.
  await waitFor(
    () => boardRow(instance, "w1"),
    (entry) => entry.state === "waiting",
    "the settle of the woken worker",
  );
  assert.equal(promptsFor(harness, "w1").length, 2);

  const row = await waitFor(
    () => boardRow(instance, "w1"),
    (entry) => entry.readSeq >= 2 && (entry.parkedOn ?? 0) >= 2,
    "the delivered row of the parked worker",
  );
  assert.ok(row.readSeq >= 2);
});

test("a mention posted while the worker is mid-turn is taken at once and delivered once at settle", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  let midTurn: { state: string; readSeq: number } | undefined;
  harness.respond([
    async () => {
      const receipt = await post(instance, "@w1 a note while you work");
      assert.deepEqual(receipt.warnings, []);
      assert.equal(receipt.seq, 2);
      // The brief's turn has not settled, so this row is the one moment that tells a delivery
      // recorded at hand-over from one recorded only when the prompt is issued.
      const row = await boardRow(instance, "w1");
      midTurn = { state: row.state, readSeq: row.readSeq };
      return fauxAssistantMessage("brief done");
    },
    fauxAssistantMessage("settling without reading the notice"),
    fauxAssistantMessage("note taken"),
  ]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "do the first job",
    model: harness.modelRef,
  });
  const seen = await waitFor(
    () => midTurn,
    (value) => value !== undefined,
    "the post landing while the brief's turn runs",
  );
  assert.equal(seen?.state, "working");
  assert.equal(seen?.readSeq, 1);
  await harness.sessionFor("w1").waitForIdle();

  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 2,
    "the settled delivery of the mid-turn post",
  );
  await harness.sessionFor("w1").waitForIdle();

  assert.deepEqual(promptsFor(harness, "w1"), [
    briefPrompt(harness, "w1", 1, "do the first job"),
    "#2 coordinator: @w1 a note while you work",
  ]);
  const session = harness.sessionFor("w1");
  assert.equal(countIn(transcriptText(session, "user"), "a note while you work"), 1);
  const row = await waitFor(
    () => boardRow(instance, "w1"),
    (entry) => entry.state === "waiting" && entry.readSeq >= 2,
    "the delivered row after the settle",
  );
  assert.deepEqual(promptsFor(harness, "w1"), [
    briefPrompt(harness, "w1", 1, "do the first job"),
    "#2 coordinator: @w1 a note while you work",
  ]);
  assert.equal(row.parkedOn, row.readSeq);
});

test("a mention posted while a stopped worker's revival runs is delivered once it completes", async (t) => {
  // Hold the revival's own session creation open, so a second post lands inside the window where
  // the board has already consumed w1's park but its roster row still reads `stopped`.
  let release: () => void = () => undefined;
  let hold: Promise<void> | undefined;
  let entered: () => void = () => undefined;
  const enteredP = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const harness = await createExtensionHarness({
    beforeSession: async () => {
      if (hold === undefined) return;
      entered();
      await hold;
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");
  await first.emit("session_shutdown", { reason: "reload" });
  const second = await harness.start({ sessionId: harness.sessionId });
  assert.equal((await boardRow(second, "w1")).state, "stopped");
  assert.equal(promptsFor(harness, "w1").length, 1);

  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.respond([fauxAssistantMessage("back on it"), fauxAssistantMessage("second part done")]);
  // The receipt of each post waits for the reopen it was handed to, so neither is awaited before
  // the window that holds the reopen open is released.
  const revivingP = post(second, "@w1 resume the plan");
  await enteredP;
  // The revival is still in flight: no session exists and the park its mention consumed is gone.
  assert.equal(harness.sessionsFor("w1").length, 1);
  const insideP = post(second, "@w1 and then the second part");
  // The second append has to reach the board inside the window, where the re-armed park hands it
  // to this same reopen; its durable line is that proof.
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.seq === 4),
    "the post that lands inside the revival window",
  );

  release();
  const reviving = await revivingP;
  const inside = await insideP;
  assert.deepEqual(reviving.warnings, []);
  assert.equal(reviving.seq, 3);
  assert.deepEqual(inside.warnings, []);
  assert.equal(inside.seq, 4);
  await waitFor(
    () => harness.sessionsFor("w1").length,
    (count) => count === 2,
    "the revived w1 session",
  );
  hold = undefined;
  await waitFor(
    () => promptsFor(harness, "w1"),
    (texts) => texts.length >= 3,
    "both mentions handed to the revived worker",
  );
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => boardRow(second, "w1"),
    (row) => row.state === "waiting" && row.readSeq >= 4,
    "the delivered row of the revived worker",
  );

  // One prompt per post, in board order: the mention that revived the worker, then the one that
  // landed while its revival ran. The post inside the window is not dropped and not sent twice.
  assert.deepEqual(promptsFor(harness, "w1"), [
    briefPrompt(harness, "w1", 1, "work"),
    "#3 coordinator: @w1 resume the plan",
    "#4 coordinator: @w1 and then the second part",
  ]);
  const revived = harness.sessionFor("w1");
  assert.equal(countIn(transcriptText(revived, "user"), "resume the plan"), 1);
  assert.equal(countIn(transcriptText(revived, "user"), "the second part"), 1);
  assert.deepEqual(transcriptText(revived, "assistant"), [
    "acknowledged",
    "back on it",
    "second part done",
  ]);
  assert.equal((await boardRow(second, "w1")).parkedOn, 4);
});

test("an @all post wakes each live member once", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first done"), fauxAssistantMessage("second done")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "first",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");
  await instance.call("swarm", {
    action: "add",
    name: "w2",
    brief: "second",
    model: harness.modelRef,
  });
  await harness.sessionFor("w2").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w2");

  const first = await idleRow(instance, "w1");
  const second = await idleRow(instance, "w2");
  assert.equal(first.readSeq, 1);
  assert.equal(second.readSeq, 3);
  assert.deepEqual(promptsFor(harness, "w1"), [briefPrompt(harness, "w1", 1, "first")]);
  assert.deepEqual(promptsFor(harness, "w2"), [briefPrompt(harness, "w2", 3, "second")]);

  harness.respond([fauxAssistantMessage("looked"), fauxAssistantMessage("looked")]);
  const receipt = await post(instance, "@all take a look");

  assert.deepEqual(receipt.warnings, []);
  await waitFor(
    () => promptsFor(harness, "w1").length === 2 && promptsFor(harness, "w2").length === 2,
    Boolean,
    "the broadcast prompt of both members",
  );
  assert.deepEqual(promptsFor(harness, "w1"), [
    briefPrompt(harness, "w1", 1, "first"),
    "#5 coordinator: @all take a look",
  ]);
  assert.deepEqual(promptsFor(harness, "w2"), [
    briefPrompt(harness, "w2", 3, "second"),
    "#5 coordinator: @all take a look",
  ]);
  await harness.sessionFor("w1").waitForIdle();
  await harness.sessionFor("w2").waitForIdle();

  const woken = await waitFor(
    () => boardRow(instance, "w2"),
    (row) => row.readSeq >= 5,
    "the delivered row of the visible member",
  );
  assert.ok(woken.readSeq >= 5);
  assert.ok((await boardRow(instance, "w1")).readSeq >= 5);
});

test("a mention of a killed member still warns and wakes the live member beside it", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first done"), fauxAssistantMessage("second done")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "first",
    model: harness.modelRef,
  });
  await instance.call("swarm", {
    action: "add",
    name: "w2",
    brief: "second",
    model: harness.modelRef,
  });
  await instance.call("swarm", { action: "kill", name: "w2" });
  await harness.sessionFor("w1").waitForIdle();

  const idle = await idleRow(instance, "w1");
  assert.equal(promptsFor(harness, "w2").length, 1);

  harness.respond([fauxAssistantMessage("continued")]);
  const receipt = await post(instance, "@w1 @w2 please continue");

  assert.deepEqual(receipt.warnings, ["killed mention @w2"]);
  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 2,
    "the wake of the live member beside the killed one",
  );
  assert.deepEqual(promptsFor(harness, "w1"), [
    briefPrompt(harness, "w1", 1, "first"),
    `#${receipt.seq} coordinator: @w1 @w2 please continue`,
  ]);
  assert.equal(promptsFor(harness, "w2").length, 1);
  await harness.sessionFor("w1").waitForIdle();

  const row = await waitFor(
    () => boardRow(instance, "w1"),
    (entry) => entry.readSeq >= receipt.seq,
    "the delivered row beside the killed member",
  );
  assert.ok(row.readSeq >= receipt.seq);
  const view = parseStatus(await instance.call("read_board", { status: true }));
  assert.equal(view.killedCount, 1);
  assert.equal(
    view.members.some((entry) => entry.name === "w2"),
    false,
  );
  assert.equal(idle.readSeq, 1);
});

test("a mention wakes a monitor that ended its tick without parking", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("tick done")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "monitor",
    brief: "watch the swarm",
    model: harness.modelRef,
  });
  await harness.sessionFor("monitor").waitForIdle();

  const idle = await idleRow(instance, "monitor");
  assert.equal(idle.readSeq, 1);
  assert.deepEqual(promptsFor(harness, "monitor"), [
    briefPrompt(harness, "monitor", 1, "watch the swarm"),
  ]);

  harness.respond([fauxAssistantMessage("watching")]);
  const receipt = await post(instance, "@monitor resume the watch");

  assert.deepEqual(receipt.warnings, []);
  await waitFor(
    () => promptsFor(harness, "monitor").length,
    (count) => count === 2,
    "the wake prompt of the idle monitor",
  );
  assert.deepEqual(promptsFor(harness, "monitor"), [
    briefPrompt(harness, "monitor", 1, "watch the swarm"),
    "#2 coordinator: @monitor resume the watch",
  ]);
  await harness.sessionFor("monitor").waitForIdle();

  const row = await waitFor(
    () => boardRow(instance, "monitor"),
    (entry) => entry.state === "waiting" && entry.readSeq >= 2,
    "the delivered row of the woken monitor",
  );
  assert.equal(row.parkedOn, 2);
  assert.equal(promptsFor(harness, "monitor").length, 2);
});

test("a mention of the coordinator wakes it without a warning", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator please check" })]),
    fauxAssistantMessage("posted"),
  ]);
  const instance = await harness.start();
  await instance.call("swarm_wait", { since: 0 });
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "watch backend",
    model: harness.modelRef,
  });

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the coordinator wake",
  );
  await harness.sessionFor("w1").waitForIdle();

  const [wake] = instance.pi.sent;
  assert.equal(wake.message.customType, "swarm_wake");
  assert.equal(wake.message.content, "#2 w1: @coordinator please check");
  const posts = (wake.message.details as { posts: Record<string, unknown>[] }).posts;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].seq, 2);
  assert.equal(posts[0].member, "w1");

  const receipts = toolResults(harness.sessionFor("w1"))
    .filter((result) => result.text.startsWith("#"))
    .map((result) => parsePost({ content: [{ type: "text", text: result.text }] }));
  assert.deepEqual(receipts, [{ seq: 2, warnings: [] }]);

  assert.equal(instance.pi.sent.length, 1);
});

test("a worker's [done] result without a mention wakes the parked coordinator once (#144)", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([
      fauxToolCall("post_message", { text: "[done] review-feature pr2.spec.md: NEEDS CHANGES" }),
    ]),
    fauxAssistantMessage("posted"),
  ]);
  const instance = await harness.start();
  await instance.call("swarm_wait", { since: 0 });
  await instance.call("swarm", {
    action: "add",
    name: "plan-reviewer",
    brief: "review pr2",
    model: harness.modelRef,
  });

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the coordinator wake",
  );
  await harness.sessionFor("plan-reviewer").waitForIdle();
  await idleRow(instance, "plan-reviewer");

  const [wake] = instance.pi.sent;
  assert.equal(wake.message.customType, "swarm_wake");
  assert.equal(
    wake.message.content,
    "#2 plan-reviewer: [done] review-feature pr2.spec.md: NEEDS CHANGES",
  );
  assert.equal(instance.pi.sent.length, 1);
});

test("a mention posted while a failed revival runs is reported instead of dropped", async (t) => {
  // The same window, but the reopen throws once it is let through: both mentions were handed to a
  // revival that could not deliver them, so both receipts must say so instead of looking delivered.
  let fail = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => undefined;
  const enteredP = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const harness = await createExtensionHarness({
    beforeSession: async (request) => {
      if (!fail || request.name !== "w1") return;
      entered();
      await gate;
      throw new Error("simulated reopen failure");
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await first.emit("session_shutdown", { reason: "reload" });
  const second = await harness.start({ sessionId: harness.sessionId });
  assert.equal((await boardRow(second, "w1")).state, "stopped");

  fail = true;
  const triggerP = post(second, "@w1 resume the plan");
  await enteredP;
  const insideP = post(second, "@w1 and then the second part");
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.seq === 3),
    "the post that lands inside the failed revival window",
  );
  release();
  const trigger = await triggerP;
  const inside = await insideP;

  // Every post the reopen was handed carries the failure on its own receipt, and no post takes a
  // turn: the member stayed stopped and only its original brief was ever prompted.
  for (const receipt of [trigger, inside]) {
    assert.ok(
      receipt.warnings.some((warning) => warning.includes("@w1") && /reviv|stopped/i.test(warning)),
      `the receipt must report the failed revival, got ${JSON.stringify(receipt.warnings)}`,
    );
  }
  assert.deepEqual(promptsFor(harness, "w1"), [briefPrompt(harness, "w1", 1, "work")]);
  await waitFor(
    () => boardRow(second, "w1"),
    (row) => row.state === "stopped",
    "w1 to remain stopped after the failed revival",
  );
});

test("rapid sibling @coordinator posts coalesce into a single swarm_wake sendMessage", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // Each worker parks itself, so no silent-worker notice reaches the coordinator under test.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", {})]),
    fauxAssistantMessage([fauxToolCall("swarm_wait", {})]),
  ]);
  const instance = await harness.start();
  await instance.call("swarm", { action: "add", name: "w1", brief: "s1", model: harness.modelRef });
  await harness.sessionFor("w1").waitForIdle();
  await instance.call("swarm", { action: "add", name: "w2", brief: "s2", model: harness.modelRef });
  await harness.sessionFor("w2").waitForIdle();

  await instance.emit("agent_start", {});
  await instance.emit("agent_settled", {});

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator first done" })]),
    fauxAssistantMessage("ok-1"),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator second done" })]),
    fauxAssistantMessage("ok-2"),
  ]);
  await post(instance, "@w1 report");
  await harness.sessionFor("w1").waitForIdle();
  await post(instance, "@w2 report");
  await harness.sessionFor("w2").waitForIdle();

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "one coalesced coordinator wake",
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(instance.pi.sent.length, 1);
  const [wake] = instance.pi.sent;
  const content = String(wake.message.content);
  assert.match(content, /#4 w1: @coordinator first done/);
  assert.match(content, /#6 w2: @coordinator second done/);
  const detailsPosts = (wake.message.details as { posts: { seq: number; member: string }[] }).posts;
  assert.equal(detailsPosts.length, 2);
});

test("a @coordinator post between flushCoordinatorWake and agent_start is never dropped", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ready-1"), fauxAssistantMessage("ready-2")]);
  const instance = await harness.start();
  await instance.call("swarm", { action: "add", name: "w1", brief: "s1", model: harness.modelRef });
  await harness.sessionFor("w1").waitForIdle();
  await instance.call("swarm", { action: "add", name: "w2", brief: "s2", model: harness.modelRef });
  await harness.sessionFor("w2").waitForIdle();

  await instance.emit("agent_start", {});
  await instance.emit("agent_settled", {});

  // First wake flushes after the debounce window, while `agent_start` has NOT fired yet.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator first" })]),
    fauxAssistantMessage("ok-1"),
  ]);
  await post(instance, "@w1 report");
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the first flushed coordinator wake",
  );
  assert.equal((await boardRow(instance, "coordinator")).state, "waiting");

  // Second `@coordinator` arrives in the gap between flushCoordinatorWake and agent_start.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator in the gap" })]),
    fauxAssistantMessage("ok-2"),
  ]);
  await post(instance, "@w2 report");
  await harness.sessionFor("w2").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 2,
    "the gap wake after flushCoordinatorWake",
  );
  assert.match(String(instance.pi.sent[1].message.content), /@coordinator in the gap/);

  await instance.emit("agent_start", {});
  const running = await boardRow(instance, "coordinator");
  assert.equal(running.state, "working");
  assert.equal(running.parkedOn, null);
});

test("mid-turn read_board or swarm_wait suppresses redundant swarm_wake follow-ups at agent_settled", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // Each worker parks itself, so no silent-worker notice reaches the coordinator under test.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", {})]),
    fauxAssistantMessage([fauxToolCall("swarm_wait", {})]),
  ]);
  const instance = await harness.start();
  await instance.call("swarm", { action: "add", name: "w1", brief: "s1", model: harness.modelRef });
  await harness.sessionFor("w1").waitForIdle();
  await instance.call("swarm", { action: "add", name: "w2", brief: "s2", model: harness.modelRef });
  await harness.sessionFor("w2").waitForIdle();

  await instance.emit("agent_start", {});

  // w1 mentions coordinator while working; coordinator consumes it via read_board.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator ping-1" })]),
    fauxAssistantMessage("ok-1"),
  ]);
  await post(instance, "@w1 step-1");
  await harness.sessionFor("w1").waitForIdle();
  await instance.call("read_board", { since: 2 });

  // w2 mentions coordinator while working; coordinator consumes it via swarm_wait.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator ping-2" })]),
    fauxAssistantMessage("ok-2"),
  ]);
  await post(instance, "@w2 step-2");
  await harness.sessionFor("w2").waitForIdle();
  await instance.call("swarm_wait", { since: 4 });

  // No wakes sent during working, and none replayed on agent_settled since all were read.
  await instance.emit("agent_settled", {});
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(instance.pi.sent.length, 0);

  // An unread mention arriving while working flushes once on agent_settled.
  await instance.emit("agent_start", {});
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator unread-ping" })]),
    fauxAssistantMessage("ok-3"),
  ]);
  await post(instance, "@w1 step-3");
  await harness.sessionFor("w1").waitForIdle();
  assert.equal(instance.pi.sent.length, 0);

  await instance.emit("agent_settled", {});
  assert.equal(instance.pi.sent.length, 1);
  assert.match(String(instance.pi.sent[0].message.content), /#8 w1: @coordinator unread-ping/);
});

test("a parked monitor's own alert posts no prompt and the next plain post wakes it once", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([
      fauxToolCall("swarm_wait", { since: 1, mentions_only: false }),
      fauxToolCall("post_message", { text: "alert" }),
    ]),
    fauxAssistantMessage("standing by"),
  ]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "monitor",
    brief: "watch",
    model: harness.modelRef,
  });
  await harness.sessionFor("monitor").waitForIdle();
  await idleRow(instance, "monitor");
  assert.equal(promptsFor(harness, "monitor").length, 1);
  assert.equal((await boardRow(instance, "monitor")).parkedMode, "anything");

  harness.respond([fauxAssistantMessage("seen")]);
  await post(instance, "plain");
  await waitFor(
    () => promptsFor(harness, "monitor").length,
    (count) => count === 2,
    "the plain post's wake",
  );
  await harness.sessionFor("monitor").waitForIdle();
  assert.equal(promptsFor(harness, "monitor").length, 2);
});

test("a 60-post blast reaches the coordinator as at most 25 posts plus an omission hint", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  await instance.call("swarm", { action: "title", title: "Demo" });
  await instance.call("swarm_wait", { since: 0 });
  harness.respond([
    fauxAssistantMessage(
      Array.from({ length: 60 }, (_, index) =>
        fauxToolCall("post_message", { text: `@coordinator n${index}` }, { id: `p${index}` }),
      ),
    ),
    fauxAssistantMessage("sent"),
  ]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "report",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count >= 1,
    "the coordinator wake",
  );

  for (const sent of instance.pi.sent) {
    const lines = String(sent.message.content).split("\n");
    assert.ok(lines.filter((line) => line.startsWith("#")).length <= 25);
  }
  assert.match(String(instance.pi.sent[0]?.message.content), /older matching posts omitted/);
});

test("posts made during an anything-park wake turn reach the worker when it ends", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
  ]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "watch",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");

  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.respond([
    async () => {
      await held;
      return fauxAssistantMessage("alpha read");
    },
    fauxAssistantMessage("the rest read"),
    // The catch-up flush turn takes this one; the steer continuation above took the previous.
    fauxAssistantMessage("done"),
  ]);
  await post(instance, "alpha");
  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 2,
    "the alpha wake",
  );
  // The unaddressed post precedes the mention, so delivering the mention alone would skip it.
  await post(instance, "beta");
  await post(instance, "@w1 gamma");
  release();

  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 3,
    "the catch-up",
  );
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");
  assert.equal(promptsFor(harness, "w1")[2], "#3 coordinator: beta\n#4 coordinator: @w1 gamma");

  // The catch-up turn saw nothing new, so the member is back to a mentions-only park.
  await waitFor(
    () => boardRow(instance, "w1"),
    (row) => row.parkedMode === "mentions",
    "the mentions park",
  );
  await post(instance, "delta");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(promptsFor(harness, "w1").length, 3);
});

test("posts made during an anything-park wake turn reach the coordinator when it ends", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "stand by",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");
  await instance.call("swarm_wait", { since: 1, mentions_only: false });
  const relay = (word: string) => relayThrough(harness, instance, word);

  await relay("alpha");
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the alpha wake",
  );
  await instance.emit("agent_start", {});
  await relay("beta");
  await instance.emit("agent_settled", {});

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 2,
    "the catch-up",
  );
  assert.match(String(instance.pi.sent[1]?.message.content), /^#\d+ w1: beta$/);

  await instance.emit("agent_start", {});
  await instance.emit("agent_settled", {});
  await relay("gamma");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(instance.pi.sent.length, 2);
});

test("after a crash, a worker with a lost session file is not briefed again", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("migrated")]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "run the migration",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(first, "w1");

  // A crash persists no `readSeq`: put back the roster as it stood before the shutdown.
  const rosterFile = path.join(harness.swarmDir, "roster.json");
  const crashed = await readFile(rosterFile, "utf8");
  await first.emit("session_shutdown", { reason: "reload" });
  await writeFile(rosterFile, crashed);
  const sessionFile = (JSON.parse(crashed) as { members: Record<string, string>[] }).members.find(
    (member) => member.name === "w1",
  )?.sessionFile;
  assert.ok(sessionFile !== undefined);
  await rm(sessionFile);

  harness.respond([fauxAssistantMessage("unwanted"), fauxAssistantMessage("unwanted")]);
  const next = await harness.start({ sessionId: harness.sessionId });
  await post(next, "@w1 status?");

  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((entry) => entry.text.includes("could not be revived")),
    "the failed-revival notice",
  );
  assert.equal(promptsFor(harness, "w1").length, 1);
  assert.equal((await boardRow(next, "w1")).state, "stopped");
});

test("a mentions-only swarm_wait ends a worker's catch-up", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
  ]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "watch",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");

  let reparked = false;
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.respond([
    // A second tool call keeps the turn going after the park.
    fauxAssistantMessage([
      fauxToolCall("swarm_wait", { since: 2 }),
      fauxToolCall("read_board", { status: true }),
    ]),
    async () => {
      reparked = true;
      await held;
      return fauxAssistantMessage("mentions only from now");
    },
    fauxAssistantMessage("pinged"),
  ]);
  await post(instance, "alpha");
  await waitFor(
    () => reparked,
    (done) => done,
    "the mentions-only park",
  );
  await post(instance, "noise");
  await post(instance, "@w1 ping");
  release();

  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 3,
    "the mention",
  );
  assert.equal(promptsFor(harness, "w1")[2], "#4 coordinator: @w1 ping");
});

test("a mentions-only swarm_wait ends the coordinator's catch-up", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "stand by",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");
  await instance.call("swarm_wait", { since: 1, mentions_only: false });
  await relayThrough(harness, instance, "alpha");
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the alpha wake",
  );

  await instance.emit("agent_start", {});
  await instance.call("swarm_wait", { since: (await readBoardFile(harness.swarmDir)).length });
  await relayThrough(harness, instance, "noise");
  await relayThrough(harness, instance, "@coordinator ping");
  await instance.emit("agent_settled", {});

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 2,
    "the mention",
  );
  assert.match(String(instance.pi.sent[1]?.message.content), /^#\d+ w1: @coordinator ping$/);
});

test("a catch-up counts each omitted post once", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
  ]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "watch",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");

  let reparked = false;
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.respond([
    // A second tool call keeps the turn going after the park.
    fauxAssistantMessage([
      fauxToolCall("swarm_wait", { since: 2, mentions_only: false }),
      fauxToolCall("read_board", { status: true }),
    ]),
    async () => {
      reparked = true;
      await held;
      return fauxAssistantMessage("watching again");
    },
    fauxAssistantMessage("read"),
  ]);
  await post(instance, "alpha");
  await waitFor(
    () => reparked,
    (done) => done,
    "the renewed anything park",
  );
  // One committed batch, so the park hands over the newest 25 and counts the other 5.
  await Promise.all(Array.from({ length: 30 }, (_, index) => post(instance, `n${index}`)));
  release();

  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 3,
    "the batch",
  );
  assert.match(promptsFor(harness, "w1")[2] ?? "", /^\(5 older matching posts omitted/);
});

test("the coordinator's catch-up counts each omitted post once", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "stand by",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");
  await instance.call("swarm_wait", { since: 1, mentions_only: false });
  await relayThrough(harness, instance, "alpha");
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the alpha wake",
  );

  await instance.emit("agent_start", {});
  await instance.call("swarm_wait", {
    since: (await readBoardFile(harness.swarmDir)).length,
    mentions_only: false,
  });
  harness.respond([
    fauxAssistantMessage(
      Array.from({ length: 30 }, (_, index) =>
        fauxToolCall("post_message", { text: `n${index}` }, { id: `p${index}` }),
      ),
    ),
    fauxAssistantMessage("sent"),
  ]);
  await post(instance, "@w1 blast");
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((entry) => entry.text === "n29"),
    "the blast",
  );
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(instance, "w1");
  await instance.emit("agent_settled", {});

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 2,
    "the batch",
  );
  assert.match(String(instance.pi.sent[1]?.message.content), /^\(5 older matching posts omitted/);
});

test("a reload inside the coordinator's wake debounce keeps the post and the anything park (F32)", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "stand by",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await idleRow(first, "w1");
  await waitFor(
    () => first.pi.sent.length,
    (count) => count === 1,
    "the silent-worker notice wake",
  );
  await first.call("swarm_wait", { since: 1, mentions_only: false });

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "alpha" })]),
    fauxAssistantMessage("sent"),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "beta" })]),
    fauxAssistantMessage("sent"),
  ]);
  await post(first, "@w1 say alpha");
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((entry) => entry.member === "w1" && entry.text === "alpha"),
    "the alpha post",
  );
  await first.emit("session_shutdown", { reason: "reload" });
  assert.equal(first.pi.sent.length, 1, "the buffered alpha wake was not sent before the reload");

  const second = await harness.start({ sessionId: harness.sessionId });
  await waitFor(
    () => second.pi.sent.length,
    (count) => count === 1,
    "the alpha wake after reload",
  );
  assert.match(String(second.pi.sent[0]?.message.content), /w1: alpha$/);
  assert.equal((await boardRow(second, "coordinator")).parkedMode, "anything");
});
