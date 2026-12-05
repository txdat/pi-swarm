import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { transcriptText, waitFor } from "../runtime/spawn-fixture.ts";
import {
  boardLine,
  coordinator,
  createExtensionHarness,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type ExtensionInstance,
  member,
  swarmDirFor,
  toolResult,
  writeRoster,
} from "./fixture.ts";

interface StatusRow {
  name: string;
  state: string;
  parkedOn: number | null;
}

interface StatusResult {
  title: string | null;
  members: StatusRow[];
}

interface RosterView {
  kind: "roster";
  members: (StatusRow & { role: string })[];
}

const status = async (instance: ExtensionInstance): Promise<StatusResult> =>
  toolResult<StatusResult>(await instance.call("swarm", { action: "status" }));

const rosterRow = async (instance: ExtensionInstance, name: string): Promise<StatusRow> => {
  const row = (await status(instance)).members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no roster row for "${name}"`);
  return row;
};

const spawn = async (
  instance: ExtensionInstance,
  model: string,
  name = "w1",
  brief = "work",
): Promise<void> => {
  await instance.call("swarm", { action: "add", name, brief, model });
};

const sorted = (values: readonly string[]): string[] => [...values].sort();

test("a fresh session registers the swarm tool active and the board tools inactive", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);

  const instance = await harness.start();

  assert.deepEqual(sorted([...instance.tools.keys()]), [
    "post_message",
    "read_board",
    "swarm",
    "swarm_wait",
  ]);
  assert.deepEqual(sorted(instance.activeTools()), ["read", "swarm"]);
});

test("a successful add activates the three board tools", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  const instance = await harness.start();
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();

  assert.deepEqual(sorted(instance.activeTools()), [
    "post_message",
    "read",
    "read_board",
    "swarm",
    "swarm_wait",
  ]);
  const row = await rosterRow(instance, "w1");
  assert.ok(row.state === "working" || row.state === "waiting");
});

test("a rejected add leaves the board tools inactive", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);

  const instance = await harness.start();

  await assert.rejects(
    () => instance.call("swarm", { action: "add", name: "w1", model: "gone/model" }),
    /gone\/model/,
  );
  assert.deepEqual(sorted(instance.activeTools()), ["read", "swarm"]);
  assert.equal(
    (await status(instance)).members.some((entry) => entry.name === "w1"),
    false,
  );
});

test("a restored swarm opens with the board tools active", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const swarmDir = harness.swarmDir;
  await writeRoster(swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "waiting", parkedOn: 1 }),
  ]);
  await writeFile(
    path.join(swarmDir, "board.jsonl"),
    `${boardLine({ seq: 1, member: "coordinator", channel: "main", text: "hello" })}\n`,
  );

  const instance = await harness.start();

  assert.deepEqual(sorted(instance.activeTools()), [
    "post_message",
    "read",
    "read_board",
    "swarm",
    "swarm_wait",
  ]);
  const posts = toolResult<{ kind: string; posts: { seq: number; text: string }[] }>(
    await instance.call("read_board", {}),
  );
  assert.deepEqual(
    posts.posts.map((post) => [post.seq, post.text]),
    [[1, "hello"]],
  );
  assert.equal((await rosterRow(instance, "w1")).state, "stopped");
});

test("a session id cannot read or write outside the swarm directory", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const outsideDir = path.join(harness.agentDir, "escape");
  const outsideFile = await writeRoster(outsideDir, "kept", [
    coordinator({ model: harness.modelRef }),
    member("outside"),
  ]);
  const before = await readFile(outsideFile, "utf8");

  const instance = await harness.start({ sessionId: "../escape" });
  await instance.call("swarm", { action: "title", title: "T" });

  const names = (await status(instance)).members.map((entry) => entry.name);
  assert.deepEqual(names, ["coordinator"]);
  const insideFile = path.join(swarmDirFor(harness.agentDir, "../escape"), "roster.json");
  assert.equal(JSON.parse(await readFile(insideFile, "utf8")).title, "T");
  assert.equal(await readFile(outsideFile, "utf8"), before);
});

test("a reload restores the board, the roster, and the stopped transitions", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const first = await harness.start();
  await spawn(first, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  await first.call("swarm", { action: "title", title: "T" });
  await first.emit("session_shutdown", { reason: "reload" });

  const second = await harness.start({ sessionId: harness.sessionId });

  const restored = await status(second);
  assert.equal(restored.title, "T");
  assert.equal(restored.members.find((entry) => entry.name === "w1")?.state, "stopped");
  const posts = toolResult<{ posts: { seq: number; text: string }[] }>(
    await second.call("read_board", {}),
  );
  assert.deepEqual(
    posts.posts.map((post) => [post.seq, post.text]),
    [[1, "@w1 work"]],
  );
  assert.equal(harness.sessionsFor("w1").length, 1);
  const view = toolResult<RosterView>(await second.call("read_board", { status: true }));
  assert.equal(view.members.find((entry) => entry.name === "coordinator")?.parkedOn, 1);
});

test("a mention after a reload revives a stopped worker with its history", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const first = await harness.start();
  await spawn(first, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  const firstSession = harness.sessionFor("w1");
  await first.emit("session_shutdown", { reason: "reload" });
  const second = await harness.start({ sessionId: harness.sessionId });

  harness.respond([fauxAssistantMessage("back on it")]);
  await second.call("post_message", { text: "@w1 resume the plan" });
  await waitFor(
    () => harness.sessionsFor("w1").length,
    (count) => count === 2,
    "the revived w1 session",
  );
  const revived = harness.sessionFor("w1");
  await revived.waitForIdle();
  await waitFor(
    async () => (await status(second)).members.find((row) => row.name === "w1")?.state,
    (state) => state === "waiting",
    "the revived worker to park",
  );

  assert.equal(revived.sessionFile, firstSession.sessionFile);
  assert.deepEqual(transcriptText(revived, "user"), [
    "work",
    "#2 coordinator in main: @w1 resume the plan",
  ]);
  assert.deepEqual(transcriptText(revived, "assistant"), ["acknowledged", "back on it"]);
  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.deepEqual(dispatched[1].text, "#2 coordinator in main: @w1 resume the plan");
  assert.equal(
    (dispatched[1].options as { expandPromptTemplates?: boolean }).expandPromptTemplates,
    false,
  );
});

test("a corrupt roster is backed up, reported, and replaced by clean state", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [coordinator({ model: harness.modelRef })]);
  const rosterFile = path.join(harness.swarmDir, "roster.json");
  await writeFile(rosterFile, "{ not json");

  const instance = await harness.start({ mode: "tui" });

  assert.equal(await readFile(`${rosterFile}.bak`, "utf8"), "{ not json");
  await assert.rejects(() => stat(rosterFile));
  assert.equal(instance.uiCalls.notify.length, 1);
  assert.equal(instance.uiCalls.notify[0][1], "warning");
  assert.match(instance.uiCalls.notify[0][0], /roster\.json/);
  assert.deepEqual(
    (await status(instance)).members.map((entry) => entry.name),
    ["coordinator"],
  );
});

test("a truncated board line is backed up, reported, and ignored", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1"),
  ]);
  const boardFile = path.join(harness.swarmDir, "board.jsonl");
  const contents = `${boardLine({ seq: 1, member: "coordinator", channel: "main", text: "hello" })}\n{"seq":2,`;
  await writeFile(boardFile, contents);

  const instance = await harness.start({ mode: "tui" });

  assert.equal(await readFile(`${boardFile}.bak`, "utf8"), contents);
  const posts = toolResult<{ posts: unknown[] }>(await instance.call("read_board", {}));
  assert.deepEqual(posts.posts, []);
  assert.equal(instance.uiCalls.notify.length, 1);
  assert.match(instance.uiCalls.notify[0][0], /board\.jsonl/);
  assert.ok(instance.activeTools().includes("read_board"));
});

test("an out-of-order board is backed up, reported, and replaced by an empty board", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1"),
  ]);
  const boardFile = path.join(harness.swarmDir, "board.jsonl");
  // Both lines are well-formed JSON with a numeric seq; only the order is one this store never
  // writes, so the store must refuse the file rather than read a wrong window from it.
  const contents = `${boardLine({ seq: 2, member: "coordinator", channel: "main", text: "second" })}\n${boardLine({ seq: 1, member: "w1", channel: "main", text: "first" })}\n`;
  await writeFile(boardFile, contents);

  const instance = await harness.start({ mode: "tui" });

  assert.equal(await readFile(`${boardFile}.bak`, "utf8"), contents);
  await assert.rejects(() => stat(boardFile));
  const posts = toolResult<{ posts: unknown[] }>(await instance.call("read_board", {}));
  assert.deepEqual(posts.posts, []);
  assert.equal(instance.uiCalls.notify.length, 1);
  assert.match(instance.uiCalls.notify[0][0], /board\.jsonl/);
  assert.match(instance.uiCalls.notify[0][0], /ascend/i);
  assert.ok(instance.activeTools().includes("read_board"));
});

test("shutdown disposes workers, persists stopped, clears TUI state, and is idempotent", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start({ mode: "tui" });
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  const session = harness.sessionFor("w1");
  let aborts = 0;
  let disposes = 0;
  const originalAbort = session.abort.bind(session);
  session.abort = async () => {
    aborts += 1;
    return originalAbort();
  };
  const originalDispose = session.dispose.bind(session);
  session.dispose = () => {
    disposes += 1;
    originalDispose();
  };

  await instance.emit("session_before_switch", { reason: "new" });
  await instance.emit("session_shutdown", { reason: "quit" });
  await instance.emit("session_shutdown", { reason: "quit" });

  assert.equal(aborts, 1);
  assert.equal(disposes, 1);
  const roster = JSON.parse(await readFile(path.join(harness.swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; state: string }[];
  };
  assert.equal(roster.members.find((entry) => entry.name === "w1")?.state, "stopped");
  assert.deepEqual(instance.uiCalls.setWidget.at(-1), ["swarm", undefined]);
  assert.equal(instance.uiCalls.setWidget.length, 2);
  assert.equal(instance.uiCalls.setWidget[0][0], "swarm");
  assert.equal(typeof instance.uiCalls.setWidget[0][1], "function");
  assert.deepEqual(instance.uiCalls.setStatus.at(-1), ["swarm", undefined]);
  assert.ok(instance.uiCalls.setStatus.length >= 2);
});

test("a hung abort is force-disposed within the deadline", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start({ shutdownTimeoutMs: 50 });
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  const session = harness.sessionFor("w1");
  let disposes = 0;
  session.abort = () => new Promise<void>(() => undefined);
  const originalDispose = session.dispose.bind(session);
  session.dispose = () => {
    disposes += 1;
    originalDispose();
  };

  const startedAt = performance.now();
  await instance.emit("session_shutdown", { reason: "reload" });
  const elapsed = performance.now() - startedAt;

  assert.ok(elapsed < 2000, `shutdown took ${elapsed} ms`);
  assert.equal(disposes, 1);
  assert.equal(DEFAULT_SHUTDOWN_TIMEOUT_MS, 5000);
  const roster = JSON.parse(await readFile(path.join(harness.swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; state: string }[];
  };
  assert.equal(roster.members.find((entry) => entry.name === "w1")?.state, "stopped");
});

test("headless mode makes no UI calls while tools stay operational", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  await writeRoster(harness.swarmDir, null, [coordinator({ model: harness.modelRef })]);
  await writeFile(path.join(harness.swarmDir, "roster.json"), "{ not json");

  const instance = await harness.start({ mode: "json" });
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  const receipt = toolResult<{ seq: number; warnings: string[] }>(
    await instance.call("post_message", { text: "hello" }),
  );
  const posts = toolResult<{ posts: { seq: number }[] }>(await instance.call("read_board", {}));
  await instance.emit("session_shutdown", { reason: "reload" });

  assert.equal(receipt.seq, 2);
  assert.deepEqual(receipt.warnings, []);
  assert.deepEqual(
    posts.posts.map((post) => post.seq),
    [1, 2],
  );
  assert.deepEqual(instance.uiCalls.notify, []);
  assert.deepEqual(instance.uiCalls.setWidget, []);
  assert.deepEqual(instance.uiCalls.setStatus, []);
  assert.deepEqual(instance.uiCalls.custom, []);
  const roster = JSON.parse(await readFile(path.join(harness.swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; state: string }[];
  };
  assert.equal(roster.members.find((entry) => entry.name === "w1")?.state, "stopped");
});

test("a mention of the parked coordinator sends one wake message", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator please check" })]),
    fauxAssistantMessage("posted"),
  ]);
  const instance = await harness.start();

  await instance.call("swarm_wait", { since: 0 });
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the coordinator wake",
  );
  const [wake] = instance.pi.sent;
  assert.equal(wake.message.customType, "swarm_wake");
  assert.equal(wake.message.display, true);
  assert.match(String(wake.message.content), /#2 w1 in main: @coordinator please check/);
  const posts = (wake.message.details as { posts: Record<string, unknown>[] }).posts;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].seq, 2);
  assert.equal(posts[0].member, "w1");
  assert.equal(posts[0].channel, "main");
  assert.equal(posts[0].text, "@coordinator please check");
  assert.deepEqual(posts[0].mentions, ["coordinator"]);
  assert.equal(typeof posts[0].ts, "string");
  assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
  // The hand-over clears the park with a write its caller does not await, so the row reports it
  // once that write lands rather than by the time the post returns.
  const cleared = await waitFor(
    () => rosterRow(instance, "coordinator"),
    (row) => row.parkedOn === null,
    "the park the hand-over cleared",
  );
  assert.equal(cleared.parkedOn, null);
});

test("ending a coordinator turn parks it, so a later mention wakes it without swarm_wait", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const post = (text: string) => [
    fauxAssistantMessage([fauxToolCall("post_message", { text })]),
    fauxAssistantMessage("posted"),
  ];
  const instance = await harness.start();

  // The first mention wakes the coordinator through the park `session_start` restored, and that
  // wake consumes it, so the turn that follows begins with no park subscription.
  harness.respond(post("@coordinator please check"));
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the first wake",
  );

  // The turn ends without an explicit swarm_wait; the settle parks at the point the turn began,
  // so the mention already handed over is not delivered a second time.
  await instance.emit("before_agent_start", {});
  await instance.emit("agent_settled", {});
  assert.equal(instance.pi.sent.length, 1);
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 2);

  // A second worker's mention must wake the coordinator with no park call of its own.
  harness.respond(post("@coordinator [done]"));
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 2,
    "the settle park's wake",
  );
  const [, wake] = instance.pi.sent;
  assert.equal(wake.message.customType, "swarm_wake");
  assert.match(String(wake.message.content), /#4 w2 in main: @coordinator \[done\]/);
  const cleared = await waitFor(
    () => rosterRow(instance, "coordinator"),
    (row) => row.parkedOn === null,
    "the park the hand-over cleared",
  );
  assert.equal(cleared.parkedOn, null);
});

test("a mention that lands while the coordinator runs without a park is handed over once", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const post = (text: string) => [
    fauxAssistantMessage([fauxToolCall("post_message", { text })]),
    fauxAssistantMessage("posted"),
  ];
  const instance = await harness.start();

  // A first mention wakes the coordinator and consumes its park, so the woken turn runs with no
  // subscription: a second mention cannot be dispatched to it as it lands.
  harness.respond(post("@coordinator first"));
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the first wake",
  );
  assert.match(String(instance.pi.sent[0].message.content), /#2 w1 in main: @coordinator first/);
  await instance.emit("before_agent_start", {});

  // The post observer hands that second mention over as it lands, once.
  harness.respond(post("@coordinator [done]"));
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 2,
    "the handover without a park",
  );
  assert.match(String(instance.pi.sent[1].message.content), /#4 w2 in main: @coordinator \[done\]/);

  // The settle parks behind a post already handed over, so it is never delivered a second time.
  await instance.emit("agent_settled", {});
  assert.equal(instance.pi.sent.length, 2);
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 4);
});

test("a mention dispatched to the settle park is not handed over again at the next settle", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const post = (text: string) => [
    fauxAssistantMessage([fauxToolCall("post_message", { text })]),
    fauxAssistantMessage("posted"),
  ];
  const instance = await harness.start();

  // The settle parks the coordinator, so the next turn starts with a live subscription.
  harness.respond(post("@coordinator first"));
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the first wake",
  );
  await instance.emit("before_agent_start", {});
  await instance.emit("agent_settled", {});
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 2);

  // A mention that lands during the next turn is dispatched to that park, and because that
  // consumes the subscription the settle that follows must park at the new head without handing
  // the same post over again.
  await instance.emit("before_agent_start", {});
  harness.respond(post("@coordinator [done]"));
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 2,
    "the dispatched wake",
  );

  await instance.emit("agent_settled", {});
  assert.equal(instance.pi.sent.length, 2);
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 4);
});

test("a settle never replaces an explicit swarm_wait with mentions_only false", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start();
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();

  await instance.call("post_message", { text: "note" });
  await instance.call("swarm_wait", { since: 2, mentions_only: false });
  await instance.emit("before_agent_start", {});
  await instance.emit("agent_settled", {});

  // The explicit park keeps its point and its mentions_only, which the roster and the wake of a
  // post without a mention prove together.
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 2);
  assert.equal(instance.pi.sent.length, 0);

  harness.respond([fauxAssistantMessage("acknowledged")]);
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the explicit park's wake",
  );
  assert.match(String(instance.pi.sent[0].message.content), /#3 coordinator in main: @w2 work/);
});

/** One member's durable `roster.json` row, as the file holds it now. */
const rosterFileRow = async (swarmDir: string, name: string) => {
  const document = JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; state: string; parkedOn: number | null }[];
  };
  return document.members.find((row) => row.name === name);
};

test("a coordinator settle parks in the board without writing the roster", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // `w1`'s brief turn mentions the coordinator, which the park `session_start` restored hands over.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator please check" })]),
    fauxAssistantMessage("posted"),
  ]);
  const instance = await harness.start();
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the coordinator hand-over",
  );
  // `w1`'s own settle writes its last row after the session reports itself idle, so the document
  // the settle below is compared with is the one every write of that turn has already reached.
  await waitFor(
    () => rosterFileRow(harness.swarmDir, "w1"),
    (row) => row?.state === "waiting",
    `"w1" settled in the roster`,
  );

  const rosterFile = path.join(harness.swarmDir, "roster.json");
  const before = await readFile(rosterFile, "utf8");
  await instance.emit("before_agent_start", {});
  await instance.emit("agent_settled", {});
  const settled = await readFile(rosterFile, "utf8");

  // The board alone holds the park a settle arms: the roster document is untouched.
  assert.equal(settled, before);
  const board = toolResult<{
    members: { name: string; parkedOn: number | null; parkedMode: string | null }[];
  }>(await instance.call("read_board", { status: true }));
  const coordinatorRow = board.members.find((row) => row.name === "coordinator");
  // The hand-over's post is `#2`, and the settle parks at the head it may see.
  assert.equal(coordinatorRow?.parkedOn, 2);
  assert.equal(coordinatorRow?.parkedMode, "mentions");
});

test("a crash-healed row restores at the visible head, not at its stale park point", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // A member a mention revived after a suspension, then a crash: its row still reads live and
  // carries the point of that earlier park, which is also the point of the mention it already took.
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", {
      state: "working",
      parkedOn: 1,
      sessionFile: path.join(harness.swarmDir, "crashed.jsonl"),
    }),
  ]);
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    `${boardLine({ seq: 1, member: "w1", channel: "main", text: "starting" })}\n${boardLine({ seq: 2, member: "coordinator", channel: "main", text: "@w1 continue", mentions: ["w1"] })}\n`,
  );

  const instance = await harness.start({ mode: "tui" });

  const healed = await rosterFileRow(harness.swarmDir, "w1");
  // A crashed member holds no park in a board that was just opened, so the heal records none.
  assert.equal(healed?.state, "stopped");
  assert.equal(healed?.parkedOn, null);
  // The restore therefore parks it at the head it may see: the mention it already took is behind it.
  const board = toolResult<{
    members: { name: string; state: string; parkedOn: number | null }[];
  }>(await instance.call("read_board", { status: true }));
  const boardRow = board.members.find((row) => row.name === "w1");
  assert.equal(boardRow?.state, "stopped");
  assert.equal(boardRow?.parkedOn, 2);

  // Nothing was handed to the member: no post reached it and the start appended none of its own.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(harness.sessionsFor("w1").length, 0);
  const lines = (await readFile(path.join(harness.swarmDir, "board.jsonl"), "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "");
  assert.equal(lines.length, 2);
});
