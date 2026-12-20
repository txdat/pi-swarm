import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { COORDINATOR_SWARM_GUARD } from "../../src/extension/index.ts";
import { createWorkerTools, type SwarmActionHandler } from "../../src/runtime/tools.ts";
import { awaitSilentNotice, transcriptText, waitFor } from "../runtime/spawn-fixture.ts";
import {
  boardLine,
  coordinator,
  createExtensionHarness,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type ExtensionInstance,
  member,
  type ParsedStatus,
  type ParsedStatusRow,
  parsePost,
  parsePosts,
  parseStatus,
  swarmDirFor,
  writeRoster,
} from "./fixture.ts";

const status = async (instance: ExtensionInstance): Promise<ParsedStatus> =>
  parseStatus(await instance.call("swarm", { action: "status" }));

const rosterRow = async (instance: ExtensionInstance, name: string): Promise<ParsedStatusRow> => {
  const row = (await status(instance)).members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no roster row for "${name}"`);
  return row;
};

const DESCRIPTION_BUDGET = 800;

const spawn = async (
  instance: ExtensionInstance,
  model: string,
  name = "w1",
  brief = "work",
): Promise<void> => {
  await instance.call("swarm", { action: "add", name, brief, model });
};

const sorted = (values: readonly string[]): string[] => [...values].sort();

test("a fresh session registers the swarm and board tools active", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);

  const instance = await harness.start();

  assert.deepEqual(sorted([...instance.tools.keys()]), [
    "post_message",
    "read_board",
    "swarm",
    "swarm_wait",
  ]);
  // Active from the start, so starting a swarm never changes the request's tool list.
  assert.deepEqual(sorted(instance.activeTools()), [
    "post_message",
    "read",
    "read_board",
    "swarm",
    "swarm_wait",
  ]);
});

test("a successful add leaves the tool list unchanged", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  const instance = await harness.start();
  const before = sorted(instance.activeTools());
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();

  assert.deepEqual(sorted(instance.activeTools()), before);
  const row = await rosterRow(instance, "w1");
  assert.ok(row.state === "working" || row.state === "waiting");
});

test("a rejected add leaves the tool list unchanged", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);

  const instance = await harness.start();

  await assert.rejects(
    () => instance.call("swarm", { action: "add", name: "w1", brief: "work", model: "gone/model" }),
    /gone\/model/,
  );
  assert.deepEqual(sorted(instance.activeTools()), [
    "post_message",
    "read",
    "read_board",
    "swarm",
    "swarm_wait",
  ]);
  assert.equal(
    (await status(instance)).members.some((entry) => entry.name === "w1"),
    false,
  );
});

test("a restored swarm opens active and mounts its widget", async (t) => {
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

  const instance = await harness.start({ mode: "tui" });

  assert.equal(instance.uiCalls.setWidget.at(-1)?.[0], "swarm");
  assert.equal(typeof instance.uiCalls.setWidget.at(-1)?.[1], "function");
  const posts = parsePosts(await instance.call("read_board", {}));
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
  await awaitSilentNotice(harness.swarmDir, "w1");
  await first.call("swarm", { action: "title", title: "T" });
  await first.emit("session_shutdown", { reason: "reload" });

  const second = await harness.start({ sessionId: harness.sessionId });

  const restored = await status(second);
  assert.equal(restored.title, "T");
  assert.equal(restored.members.find((entry) => entry.name === "w1")?.state, "stopped");
  const posts = parsePosts(await second.call("read_board", {}));
  assert.deepEqual(
    posts.posts.map((post) => [post.seq, post.member]),
    [
      [1, "coordinator"],
      [2, "w1"],
    ],
  );
  assert.equal(posts.posts[0]?.text, "@w1 work");
  assert.match(posts.posts[1]?.text ?? "", /^@coordinator worker "w1" ended its turn without/);
  assert.equal(harness.sessionsFor("w1").length, 1);
  const view = parseStatus(await second.call("read_board", { status: true }));
  // The coordinator was handed w1's notice, so it restores parked after it.
  assert.equal(view.members.find((entry) => entry.name === "coordinator")?.parkedOn, 2);
  assert.equal(view.members.find((entry) => entry.name === "w1")?.parkedOn, 1);
});

test("a mention after a reload revives a stopped worker with its history", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const first = await harness.start();
  await spawn(first, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");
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

  const sessionsDir = `${path.join(harness.swarmDir, "sessions")}${path.sep}`;
  assert.ok(
    revived.sessionFile?.startsWith(sessionsDir),
    `expected revived sessionFile under ${sessionsDir}, got ${revived.sessionFile}`,
  );
  assert.equal(revived.sessionFile, firstSession.sessionFile);
  assert.deepEqual(transcriptText(revived, "user"), [
    `You are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: work`,
    "#3 coordinator: @w1 resume the plan",
  ]);
  assert.deepEqual(transcriptText(revived, "assistant"), ["acknowledged", "back on it"]);
  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.deepEqual(dispatched[1].text, "#3 coordinator: @w1 resume the plan");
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

test("a torn final board line is truncated in place, keeping valid posts and reporting a warning", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1"),
  ]);
  const boardFile = path.join(harness.swarmDir, "board.jsonl");
  const validLine = boardLine({ seq: 1, member: "coordinator", channel: "main", text: "hello" });
  const contents = `${validLine}\n{"seq":2,`;
  await writeFile(boardFile, contents);

  const instance = await harness.start({ mode: "tui" });

  await assert.rejects(() => stat(`${boardFile}.bak`));
  assert.equal(await readFile(boardFile, "utf8"), `${validLine}\n`);
  const posts = parsePosts(await instance.call("read_board", {}));
  assert.deepEqual(
    posts.posts.map((post) => [post.seq, post.text]),
    [[1, "hello"]],
  );
  assert.equal(instance.uiCalls.notify.length, 1);
  assert.match(instance.uiCalls.notify[0][0], /board\.jsonl/);

  const next = parsePost(await instance.call("post_message", { text: "after recovery" }));
  assert.equal(next.seq, 2);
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
  const posts = parsePosts(await instance.call("read_board", {}));
  assert.deepEqual(posts.posts, []);
  assert.equal(instance.uiCalls.notify.length, 1);
  assert.match(instance.uiCalls.notify[0][0], /board\.jsonl/);
  assert.match(instance.uiCalls.notify[0][0], /ascend/i);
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

  await instance.emit("session_shutdown", { reason: "reload" });
  await instance.emit("session_shutdown", { reason: "quit" });
  await instance.emit("session_shutdown", { reason: "quit" });

  assert.equal(aborts, 1);
  assert.equal(disposes, 1);
  const roster = JSON.parse(await readFile(path.join(harness.swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; status: string }[];
  };
  assert.equal(roster.members.find((entry) => entry.name === "w1")?.status, "stopped");
  assert.deepEqual(instance.uiCalls.setWidget.at(-1), ["swarm", undefined]);
  assert.equal(instance.uiCalls.setWidget.length, 2);
  assert.equal(instance.uiCalls.setWidget[0][0], "swarm");
  assert.equal(typeof instance.uiCalls.setWidget[0][1], "function");
  assert.deepEqual(instance.uiCalls.setStatus.at(-1), ["swarm", undefined]);
  assert.ok(instance.uiCalls.setStatus.length >= 2);
});

test("cancelled session_before_switch leaves the active swarm open and responsive", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged"), fauxAssistantMessage("still alive")]);
  const instance = await harness.start({ mode: "tui" });
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();

  await instance.emit("session_before_switch", { reason: "new" });

  await instance.call("post_message", { text: "@w1 still here?" });
  await waitFor(
    () => (harness.prompts.get("w1") ?? []).length,
    (count) => count === 2,
    "worker w1 responds after cancelled switch",
  );
  await harness.sessionFor("w1").waitForIdle();
  assert.equal((await rosterRow(instance, "w1")).state, "waiting");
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
    members: { name: string; status: string }[];
  };
  assert.equal(roster.members.find((entry) => entry.name === "w1")?.status, "stopped");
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
  await awaitSilentNotice(harness.swarmDir, "w1");
  const receipt = parsePost(await instance.call("post_message", { text: "hello" }));
  const posts = parsePosts(await instance.call("read_board", {}));
  await instance.emit("session_shutdown", { reason: "reload" });

  assert.equal(receipt.seq, 3);
  assert.deepEqual(receipt.warnings, []);
  assert.deepEqual(
    posts.posts.map((post) => post.seq),
    [1, 2, 3],
  );
  assert.deepEqual(instance.uiCalls.notify, []);
  assert.deepEqual(instance.uiCalls.setWidget, []);
  assert.deepEqual(instance.uiCalls.setStatus, []);
  assert.deepEqual(instance.uiCalls.custom, []);
  const roster = JSON.parse(await readFile(path.join(harness.swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; status: string }[];
  };
  assert.equal(roster.members.find((entry) => entry.name === "w1")?.status, "stopped");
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
  assert.match(String(wake.message.content), /#2 w1: @coordinator please check/);
  const posts = (wake.message.details as { posts: Record<string, unknown>[] }).posts;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].seq, 2);
  assert.equal(posts[0].member, "w1");
  assert.equal(posts[0].text, "@coordinator please check");
  assert.deepEqual(posts[0].mentions, ["coordinator"]);
  assert.equal(typeof posts[0].ts, "string");
  assert.deepEqual(wake.options, { triggerTurn: true, deliverAs: "followUp" });
  // The buffer park stays armed on `#2` until `agent_start` transitions the coordinator to
  // `"working"`, preventing any gap between flush and turn start; `agent_start` clears it.
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 2);
  await instance.emit("agent_start", {});
  const cleared = await rosterRow(instance, "coordinator");
  assert.equal(cleared.state, "working");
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
  await instance.emit("agent_start", {});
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
  assert.match(String(wake.message.content), /#4 w2: @coordinator \[done\]/);
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 4);
  await instance.emit("agent_start", {});
  const cleared = await rosterRow(instance, "coordinator");
  assert.equal(cleared.state, "working");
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
  assert.match(String(instance.pi.sent[0].message.content), /#2 w1: @coordinator first/);
  await instance.emit("agent_start", {});

  // While coordinator works, wakes are held until `agent_settled` and only unread mentions
  // flush once; `agent_settled` leaves the park armed so the next `agent_start` clears it.
  harness.respond(post("@coordinator [done]"));
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();
  assert.equal(instance.pi.sent.length, 1);

  await instance.emit("agent_settled", {});
  assert.equal(instance.pi.sent.length, 2);
  assert.match(String(instance.pi.sent[1].message.content), /#4 w2: @coordinator \[done\]/);
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 4);
  await instance.emit("agent_start", {});
  const cleared = await rosterRow(instance, "coordinator");
  assert.equal(cleared.state, "working");
  assert.equal(cleared.parkedOn, null);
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
  await instance.emit("agent_start", {});
  await instance.emit("agent_settled", {});
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 2);

  // A mention that lands during the next turn is held while working and delivered once at settle;
  // a second turn without new mentions does not deliver it again.
  await instance.emit("agent_start", {});
  harness.respond(post("@coordinator [done]"));
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();
  assert.equal(instance.pi.sent.length, 1);

  await instance.emit("agent_settled", {});
  assert.equal(instance.pi.sent.length, 2);
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 4);

  await instance.emit("agent_start", {});
  await instance.emit("agent_settled", {});
  assert.equal(instance.pi.sent.length, 2);
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 4);
});

test("a settle never replaces an explicit swarm_wait with mentions_only false", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // w1 parks itself, so no silent-worker notice wakes the coordinator under test.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", {})]),
    fauxAssistantMessage("acknowledged"),
  ]);
  const instance = await harness.start();
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();

  await instance.call("post_message", { text: "note" });
  await instance.call("swarm_wait", { since: 2, mentions_only: false });
  await instance.emit("agent_start", {});
  await instance.emit("agent_settled", {});

  // The explicit park keeps its point and its mentions_only, which the roster and the wake of a
  // post without a mention prove together.
  assert.equal((await rosterRow(instance, "coordinator")).parkedOn, 2);
  assert.equal(instance.pi.sent.length, 0);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "unmentioned note" })]),
    fauxAssistantMessage("acknowledged"),
  ]);
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();

  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "the explicit park's wake",
  );
  assert.equal(String(instance.pi.sent[0].message.content), "#4 w2: unmentioned note");
});

/** One member's durable `roster.json` row, as the file holds it now. */
const rosterFileRow = async (swarmDir: string, name: string) => {
  const document = JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; status: string; parkedOn: number | null }[];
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
    () => rosterRow(instance, "w1"),
    (row) => row.state === "waiting",
    `"w1" settled in memory`,
  );

  const rosterFile = path.join(harness.swarmDir, "roster.json");
  const before = await readFile(rosterFile, "utf8");
  assert.equal((await rosterRow(instance, "coordinator")).state, "waiting");
  await instance.emit("agent_start", {});
  assert.equal((await rosterRow(instance, "coordinator")).state, "working");
  await instance.emit("agent_settled", {});
  assert.equal((await rosterRow(instance, "coordinator")).state, "waiting");
  const settled = await readFile(rosterFile, "utf8");

  // The board alone holds the park a settle arms: the roster document is untouched.
  assert.equal(settled, before);
  const board = parseStatus(await instance.call("read_board", { status: true }));
  const coordinatorRow = board.members.find((row) => row.name === "coordinator");
  // The hand-over's post is `#2`, and the settle parks at the head it may see.
  assert.equal(coordinatorRow?.parkedOn, 2);
  assert.equal(coordinatorRow?.parkedMode, "mentions");
});

test("a crash-healed row restores from readSeq, not at its stale park point", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // A member a mention revived after a suspension, then a crash: its row still reads live and
  // carries the point of that earlier park, while readSeq records it already took #2.
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", {
      state: "working",
      parkedOn: 1,
      readSeq: 2,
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
  assert.equal(healed?.status, "stopped");
  assert.equal(healed?.parkedOn, null);
  // The restore therefore parks it at the head it may see: the mention it already took is behind it.
  const board = parseStatus(await instance.call("read_board", { status: true }));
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

test("worker agent_end forwards subagent usage to pi.appendUsage", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  const instance = await harness.start();
  await spawn(instance, harness.modelRef);
  const worker = harness.sessionFor("w1");
  await worker.waitForIdle();

  const lastAssistant = [...worker.messages].reverse().find((entry) => entry.role === "assistant");
  assert.ok(lastAssistant !== undefined);
  assert.equal(instance.pi.usages.length, 1);
  const recorded = instance.pi.usages[0];
  assert.equal(recorded.kind, "subagent");
  assert.equal(recorded.note, "w1");
  assert.equal(`${recorded.provider}/${recorded.model}`, harness.modelRef);
  assert.deepEqual(recorded.usage, lastAssistant.usage);
});

test("worker agent_end forwards usage for every assistant step in a multi-tool turn", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator [done] finished" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("posted"),
  ]);

  const instance = await harness.start();
  await spawn(instance, harness.modelRef);
  const worker = harness.sessionFor("w1");
  await worker.waitForIdle();

  const assistants = worker.messages.filter((entry) => entry.role === "assistant");
  assert.equal(assistants.length, 2);
  assert.equal(instance.pi.usages.length, 2);
  assert.deepEqual(
    instance.pi.usages.map((entry) => entry.usage),
    assistants.map((entry) => entry.usage),
  );
});

test("worker compaction_end forwards subagent usage to pi.appendUsage", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // Keep only the latest step out of compaction, so the brief turn is summarized too.
  await writeFile(
    path.join(harness.agentDir, "settings.json"),
    JSON.stringify({ compaction: { reserveTokens: 1, keepRecentTokens: 1 } }),
  );
  harness.respond([
    fauxAssistantMessage("acknowledged"),
    fauxAssistantMessage("checkpoint one"),
    fauxAssistantMessage("checkpoint two"),
    fauxAssistantMessage("checkpoint three"),
  ]);

  const instance = await harness.start();
  await spawn(instance, harness.modelRef);
  const worker = harness.sessionFor("w1");
  await worker.waitForIdle();
  assert.equal(instance.pi.usages.length, 1);

  const result = await worker.compact();
  assert.ok(result.usage !== undefined);
  await waitFor(
    () => instance.pi.usages.length,
    (length) => length === 2,
    "compaction usage",
  );
  const recorded = instance.pi.usages[1];
  assert.equal(recorded.kind, "subagent");
  assert.equal(recorded.note, "w1");
  assert.equal(`${recorded.provider}/${recorded.model}`, harness.modelRef);
  assert.deepEqual(recorded.usage, result.usage);

  // A compaction that fails before summarizing records nothing.
  await assert.rejects(() => worker.compact());
  assert.equal(instance.pi.usages.length, 2);
});

test("worker agent_end is safe when pi.appendUsage is absent", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  const instance = await harness.start({ omitAppendUsage: true });
  await spawn(instance, harness.modelRef);
  await harness.sessionFor("w1").waitForIdle();

  assert.deepEqual(instance.pi.usages, []);
  const row = await rosterRow(instance, "w1");
  assert.ok(row.state === "working" || row.state === "waiting");
});

test("the tool list is unchanged on a restart once the last worker is killed", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start();
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();
  const before = sorted(instance.activeTools());
  await instance.call("swarm", { action: "kill", name: "w1" });
  await instance.emit("session_shutdown", { reason: "reload" });

  const next = await harness.start({ sessionId: harness.sessionId, mode: "tui" });

  assert.deepEqual(sorted(next.activeTools()), before);
  // Only a killed member is left, so the swarm reopens inactive: no widget is mounted.
  assert.deepEqual(next.uiCalls.setWidget, []);
});

test("the coordinator's swarm tool matches a worker's and the guard rides in guidelines, within a byte budget", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();

  const workerSwarm = createWorkerTools({
    caller: "w1",
    actions: {} as SwarmActionHandler,
  }).find((tool) => tool.name === "swarm");
  assert.equal(instance.tools.get("swarm")?.description, workerSwarm?.description);
  const guidelines = instance.tools.get("post_message")?.promptGuidelines ?? [];
  assert.equal(guidelines[0], COORDINATOR_SWARM_GUARD);
  for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
    const bytes = Buffer.byteLength(instance.tools.get(name)?.description ?? "");
    assert.ok(bytes > 0 && bytes <= DESCRIPTION_BUDGET, `${name} is ${bytes} bytes`);
  }
});

test("a quit that lands while the swarm is opening releases and removes it (F42)", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  await instance.emit("session_shutdown", { reason: "reload" });

  const starting = instance.emit("session_start", { reason: "startup" });
  await instance.emit("session_shutdown", { reason: "quit" });
  await starting;

  await assert.rejects(stat(harness.swarmDir), { code: "ENOENT" });
  const next = await harness.start({ sessionId: harness.sessionId });
  assert.deepEqual(next.uiCalls.notify, []);
  await next.call("swarm", { action: "title", title: "reopened" });
});
