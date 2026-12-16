import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { MAX_DELIVERED_POST_CHARS } from "../../src/board/board-store.ts";
import type { SwarmPanel } from "../../src/ui/panel.ts";
import { awaitSilentNotice, transcriptText, waitFor } from "../runtime/spawn-fixture.ts";
import {
  boardLine,
  coordinator,
  createExtensionHarness,
  type ExtensionInstance,
  member,
  parseModel,
  parsePosts,
  parseStatus,
  toolText,
  writeRoster,
} from "./fixture.ts";

const fakeTui = (): TUI => ({ requestRender: () => undefined }) as unknown as TUI;

const boardRows = async (instance: ExtensionInstance) =>
  parseStatus(await instance.call("read_board", { status: true })).members;

const boardRow = async (instance: ExtensionInstance, name: string) => {
  const row = (await boardRows(instance)).find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no board status row for "${name}"`);
  return row;
};

const swarmStatus = async (instance: ExtensionInstance) =>
  parseStatus(await instance.call("swarm", { action: "status" }));

const statusModel = async (instance: ExtensionInstance, name: string): Promise<string | null> => {
  const row = (await swarmStatus(instance)).members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no swarm status row for "${name}"`);
  return row.model;
};

const rosterModel = async (swarmDir: string, name: string): Promise<string | null> => {
  const document = JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; model: string | null }[];
  };
  const row = document.members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no roster.json row for "${name}"`);
  return row.model;
};

const boardFile = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

test("drawing the widget leaves the coordinator's readSeq to its own reads", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef, parkedOn: 0 }),
    member("w1", { state: "stopped", status: "stopped" }),
  ]);
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "w1", channel: "main", text: "one" }),
      boardLine({ seq: 2, member: "w1", channel: "main", text: "two" }),
      boardLine({ seq: 3, member: "w1", channel: "main", text: "three" }),
      boardLine({ seq: 4, member: "w1", channel: "side", text: "four" }),
    ]),
  );

  const instance = await harness.start({ mode: "tui" });
  const factory = instance.uiCalls.setWidget[0]?.[1] as ((tui: TUI) => SwarmPanel) | undefined;
  if (factory === undefined) throw new Error("the widget was not mounted for the restored swarm");
  const panel = factory(fakeTui());
  await panel.refresh();
  await panel.refresh();

  // Seq 4 is on a channel the coordinator was never assigned but now reads, so it is the newest
  // post the panel and the coordinator's own view both hold, while the coordinator has still read
  // nothing. The newest post's line goes to the footer status, so the widget drawing it cannot move
  // the coordinator's own read cursor.
  assert.equal((await boardRow(instance, "coordinator")).readSeq, 0);
  const lines = panel.render(80);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.ok(lines[0]?.endsWith("#4"), `summary line: ${lines[0]}`);
  assert.deepEqual(instance.uiCalls.setStatus.at(-1), ["swarm", "#4 w1: four"]);

  const posts = parsePosts(await instance.call("read_board", {}));
  assert.deepEqual(
    posts.posts.map((post) => post.seq),
    [1, 2, 3, 4],
  );
  assert.equal((await boardRow(instance, "coordinator")).readSeq, 4);
  panel.dispose();
});

test("legacy roster without readSeq and parkedOn=null resumes at board.head() without historical replay storm", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef, parkedOn: null }),
    member("w1", { state: "stopped", status: "stopped", parkedOn: null }),
  ]);
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "coordinator", text: "@w1 old task", mentions: ["w1"] }),
      boardLine({
        seq: 2,
        member: "w1",
        text: "@coordinator old reply",
        mentions: ["coordinator"],
      }),
      boardLine({ seq: 3, member: "w1", text: "plain note" }),
    ]),
  );

  const instance = await harness.start();
  await new Promise((resolve) => setTimeout(resolve, 220));
  const coordinatorRow = await boardRow(instance, "coordinator");
  const workerRow = await boardRow(instance, "w1");

  assert.equal(coordinatorRow.parkedOn, 3);
  assert.equal(workerRow.parkedOn, 3);
  assert.equal(coordinatorRow.readSeq, 0);
  assert.equal(workerRow.readSeq, 0);
  assert.equal(instance.pi.sent.length, 0);
  assert.equal(harness.sessionsFor("w1").length, 0);
});

test("a persisted readSeq above a reset board's head is capped, so new posts still wake", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // The roster remembers seq 7, but the board was reset to empty.
  await writeRoster(harness.swarmDir, null, [
    { ...coordinator({ model: harness.modelRef, parkedOn: 7 }), readSeq: 7 },
  ]);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator hi" })]),
    fauxAssistantMessage("done"),
  ]);
  const instance = await harness.start();
  assert.equal((await boardRow(instance, "coordinator")).readSeq, 0);

  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "say hi",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count >= 1,
    "coordinator woken by #2",
  );
  assert.match(String(instance.pi.sent[0]?.message.content ?? ""), /#2 w1: @coordinator hi/);
});

test("after a restart readSeq restores from roster while lastPostSeq comes from the board", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await mkdir(harness.swarmDir, { recursive: true });
  await writeFile(
    path.join(harness.swarmDir, "roster.json"),
    `${JSON.stringify(
      {
        title: null,
        members: [
          { ...coordinator({ model: harness.modelRef }), readSeq: 1, lastPostSeq: 2 },
          { ...member("w1", { state: "stopped" }), readSeq: 1, lastPostSeq: 2 },
        ],
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "w1", channel: "main", text: "one" }),
      boardLine({ seq: 2, member: "w1", channel: "main", text: "two" }),
      boardLine({ seq: 3, member: "coordinator", channel: "main", text: "three" }),
    ]),
  );

  const instance = await harness.start();
  const counters = (row: { name: string; readSeq: number; lastPostSeq: number }) => ({
    name: row.name,
    readSeq: row.readSeq,
    lastPostSeq: row.lastPostSeq,
  });
  const expected = [
    { name: "coordinator", readSeq: 1, lastPostSeq: 3 },
    { name: "w1", readSeq: 1, lastPostSeq: 2 },
  ];

  assert.deepEqual((await swarmStatus(instance)).members.map(counters), expected);
  assert.deepEqual((await boardRows(instance)).map(counters), expected);
});

test("a coordinator swarm(model) switch moves the row through the host's model_select", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  const selected = harness.modelRefFor("faux-2");

  const switched = parseModel(await instance.call("swarm", { action: "model", model: selected }));

  assert.equal(switched.switched, "coordinator");
  assert.equal(switched.model, selected);
  // `setModel` fires the event, whose handler owns the row; the orchestrator must not disagree.
  assert.equal(instance.ctx.model?.id, "faux-2");
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), selected);
  assert.equal(await statusModel(instance, "coordinator"), selected);
});

test("a coordinator swarm(model) switch with a :<thinking> suffix sets the host's thinking level", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  const selected = harness.modelRefFor("faux-2");

  const switched = parseModel(
    await instance.call("swarm", { action: "model", model: `${selected}:high` }),
  );

  assert.equal(switched.model, `${selected}:high`);
  assert.equal(instance.ctx.model?.id, "faux-2");
  assert.deepEqual(instance.pi.thinkingLevels, ["high"]);
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), selected);

  await instance.call("swarm", { action: "model", model: harness.modelRefFor("faux-1") });
  assert.deepEqual(instance.pi.thinkingLevels, ["high"]);
  await assert.rejects(
    instance.call("swarm", { action: "model", model: "faux/missing:high" }),
    /unknown model/,
  );
  assert.deepEqual(instance.pi.thinkingLevels, ["high"]);
});

test("a host model switch updates the coordinator row and the model an add without model spawns", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start();
  const selected = harness.modelRefFor("faux-2");

  await instance.selectModel("faux-2");
  await instance.call("swarm", { action: "add", name: "w1", brief: "work" });
  await harness.sessionFor("w1").waitForIdle();

  assert.equal(await statusModel(instance, "coordinator"), selected);
  assert.equal(await statusModel(instance, "w1"), selected);
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), selected);
});

test("session start heals a coordinator row persisted with another model", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRefFor("faux-2") }),
  ]);

  const instance = await harness.start();

  assert.equal(await statusModel(instance, "coordinator"), harness.modelRef);
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), harness.modelRef);
});

test("a failed roster write during model sync is reported and does not escape the event", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });
  await instance.call("swarm", { action: "title", title: "T" });
  // A non-empty directory where the roster file was makes the store's rename fail for any user.
  const rosterFile = path.join(harness.swarmDir, "roster.json");
  await rm(rosterFile);
  await mkdir(rosterFile, { recursive: true });
  await writeFile(path.join(rosterFile, "keep"), "x");

  await instance.selectModel("faux-2");

  const failure = instance.uiCalls.notify.find(([, type]) => type === "error");
  assert.ok(failure !== undefined, JSON.stringify(instance.uiCalls.notify));
  assert.match(failure[0], /roster write failed/);
  assert.equal(await statusModel(instance, "coordinator"), harness.modelRef);
});

test("a coordinator fork reads the session file the host has when the fork is requested", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();

  // A fresh Pi session has no file until its first turn is flushed; the host has one by now.
  const hostDir = path.join(harness.base, "host");
  await mkdir(hostDir, { recursive: true });
  const host = SessionManager.create(harness.repo, hostDir);
  host.appendMessage({ role: "user", content: "remember the plan", timestamp: Date.now() });
  const hostFile = host.getSessionFile();
  if (hostFile === undefined) throw new Error("the fixture host session has no file");
  instance.setSessionFile(hostFile);

  harness.respond([fauxAssistantMessage("on it")]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "take it from here",
    fork: "coordinator",
  });
  await harness.sessionFor("w1").waitForIdle();

  const user = transcriptText(harness.sessionFor("w1"), "user");
  const inherited = user.indexOf("remember the plan");
  assert.ok(inherited >= 0, user.join("\n"));
  assert.ok(
    inherited <
      user.indexOf(
        `You are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: take it from here`,
      ),
    user.join("\n"),
  );
});

test("reload persists readSeq for worker and coordinator and resumes unread mentions for working workers", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first done")]);
  const first = await harness.start();

  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "initial task",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  // Coordinator reads #1 so its readSeq becomes 1, then settles.
  await first.call("read_board", { since: 0 });
  await first.emit("agent_settled", {});

  // Append an unread @w1 mention and an unread @coordinator mention directly as if mid-shutdown,
  // and mark w1 as working (parkedOn: null) with readSeq: 1 in roster.json.
  const rosterFile = path.join(harness.swarmDir, "roster.json");
  await first.emit("session_shutdown", { reason: "reload" });
  const savedRoster = JSON.parse(await readFile(rosterFile, "utf8")) as {
    title: string | null;
    members: Record<string, unknown>[];
  };
  const coordSaved = savedRoster.members.find((m) => m.name === "coordinator");
  const w1Saved = savedRoster.members.find((m) => m.name === "w1");
  assert.equal(coordSaved?.status, "active");
  assert.equal(coordSaved?.readSeq, 1);
  assert.equal(w1Saved?.status, "stopped");
  assert.equal(w1Saved?.readSeq, 1);

  // Simulate w1 having been working (parkedOn: null) at shutdown with an unread #2 @w1 and #3 @coordinator.
  if (w1Saved !== undefined) w1Saved.parkedOn = null;
  await writeFile(rosterFile, `${JSON.stringify(savedRoster, null, 2)}\n`);
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "coordinator", text: "@w1 initial task", mentions: ["w1"] }),
      boardLine({ seq: 2, member: "coordinator", text: "@w1 unread task", mentions: ["w1"] }),
      boardLine({
        seq: 3,
        member: "w1",
        text: "@coordinator unread report",
        mentions: ["coordinator"],
      }),
    ]),
  );

  harness.respond([fauxAssistantMessage("resumed unread")]);
  const second = await harness.start({ sessionId: harness.sessionId });
  await waitFor(
    () => (harness.prompts.get("w1") ?? []).length,
    (count) => count === 2,
    "w1 revived and prompted for unread mention",
  );
  await harness.sessionFor("w1").waitForIdle();
  assert.deepEqual(
    (harness.prompts.get("w1") ?? []).map((p) => p.text),
    [
      `You are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: initial task`,
      "#2 coordinator: @w1 unread task",
    ],
  );
  await waitFor(
    () => second.pi.sent.length,
    (count) => count >= 1,
    "coordinator wake sent",
  );
  assert.match(
    String(second.pi.sent.at(-1)?.message.content ?? ""),
    /#3 w1: @coordinator unread report/,
  );
});

test("a note over the cap addressed to the coordinator arrives whole in its wake, stub in the details", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const report = `@coordinator ${"m".repeat(2100)} tail-marker`;
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: report })]),
    fauxAssistantMessage("w1 settled"),
  ]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "report",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  await waitFor(
    () => first.pi.sent.length,
    (count) => count >= 1,
    "coordinator woken with the note inline",
  );
  const sent = first.pi.sent[0]?.message;
  assert.ok(sent !== undefined);
  assert.equal(sent.content, `#2 w1: ${report}`);
  const posts = (sent.details as { posts: { text: string }[] }).posts;
  assert.match(posts[0].text, /^@coordinator read .*2\.md$/);
});

test("after reload and revival the cursor holds, a later mention wakes once, and old note paths resolve", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const report = `@coordinator ${"n".repeat(MAX_DELIVERED_POST_CHARS + 100)}`;
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: report })]),
    fauxAssistantMessage("w1 settled"),
  ]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "report",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  const note = path.join(harness.swarmDir, "notes", "2.md");
  await waitFor(
    () => first.pi.sent.length,
    (count) => count >= 1,
    "coordinator woken by the stub",
  );
  assert.match(String(first.pi.sent[0]?.message.content ?? ""), /#2 w1: @coordinator read /);
  assert.equal(
    toolText(await first.call("swarm_wait", { since: 0 })),
    "parked (since=2, mentions_only=true)",
  );
  await first.emit("agent_settled", {});
  await first.emit("session_shutdown", { reason: "reload" });

  const second = await harness.start({ sessionId: harness.sessionId });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(second.pi.sent.length, 0);
  assert.equal(await readFile(note, "utf8"), report);
  assert.equal(
    toolText(await second.call("swarm_wait", { since: 0 })),
    "parked (since=2, mentions_only=true)",
  );

  // w1 is stopped after the reload; a new mention revives it with that one post only.
  harness.respond([fauxAssistantMessage("revived")]);
  await second.call("post_message", { text: "@w1 next" });
  await waitFor(
    () => (harness.prompts.get("w1") ?? []).length,
    (count) => count === 2,
    "w1 revived for the new mention",
  );
  await harness.sessionFor("w1").waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(
    (harness.prompts.get("w1") ?? []).slice(1).map((entry) => entry.text),
    ["#3 coordinator: @w1 next"],
  );
});

test("first post_message on a fresh swarm before any roster write succeeds without ENOENT", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  const receipt = await instance.call("post_message", { text: "hello fresh swarm" });
  assert.equal(receipt.content[0]?.text, "#1");
});

test("reload does not replay already-handled posts for parked coordinator or monitor and swarm_wake advances coordinator readSeq", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator ping from w1" })]),
    fauxAssistantMessage("w1 settled"),
  ]);
  const first = await harness.start();

  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "say hi",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  // Wait for coordinator's debounced swarm_wake to fire and verify its readSeq advanced to 2.
  await waitFor(
    () => first.pi.sent.length,
    (count) => count >= 1,
    "coordinator swarm_wake delivered",
  );
  assert.equal((await boardRow(first, "coordinator")).readSeq, 2);

  // Simulate monitor with readSeq=2 that posted #3 itself and auto-parked at parkedOn=3 (anything),
  // and coordinator parked at parkedOn=2. Neither should replay on reload.
  await first.emit("agent_settled", {});
  await first.emit("session_shutdown", { reason: "reload" });

  const rosterFile = path.join(harness.swarmDir, "roster.json");
  const saved = JSON.parse(await readFile(rosterFile, "utf8")) as {
    title: string | null;
    members: Record<string, unknown>[];
  };
  saved.members.push({
    name: "monitor",
    status: "stopped",
    model: harness.modelRef,
    spawner: "coordinator",
    depth: 1,
    sessionFile: harness.sessionFor("w1").sessionFile,
    workspaceRecord: null,
    parkedOn: 3,
    parkedMode: "anything",
    readSeq: 2,
  });
  await writeFile(rosterFile, `${JSON.stringify(saved, null, 2)}\n`);
  await writeFile(
    path.join(harness.swarmDir, "board.jsonl"),
    boardFile([
      boardLine({ seq: 1, member: "coordinator", text: "@w1 say hi", mentions: ["w1"] }),
      boardLine({
        seq: 2,
        member: "w1",
        text: "@coordinator ping from w1",
        mentions: ["coordinator"],
      }),
      boardLine({ seq: 3, member: "monitor", text: "monitor self post" }),
    ]),
  );

  const second = await harness.start({ sessionId: harness.sessionId });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(second.pi.sent.length, 0);
  assert.equal(harness.sessionsFor("monitor").length, 0);
  assert.equal((await boardRow(second, "coordinator")).parkedOn, 2);
  assert.equal((await boardRow(second, "monitor")).parkedOn, 3);
});

test("coordinator parked with mentions_only=false preserves mode across buffered wakes", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();
  await instance.call("swarm", { action: "title", title: "Demo" });
  await instance.call("swarm_wait", { since: 0, mentions_only: false });

  // An unmentioned post wakes coordinator because mentions_only=false; during debounce window
  // the buffer park must preserve mentions_only=false rather than downgrading to mentions.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "broadcast-like note" })]),
    fauxAssistantMessage("noted"),
  ]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "report",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  const beforeFlush = await boardRow(instance, "coordinator");
  assert.equal(beforeFlush.parkedMode, "anything");

  // Wait for wake flush, then ensure non-mention post before agent_start still wakes via anything mode.
  await waitFor(
    () => instance.pi.sent.length,
    (count) => count === 1,
    "coordinator anything-mode wake sent",
  );
  assert.equal((await boardRow(instance, "coordinator")).parkedMode, "anything");
});

test("restore wake with >25 unread posts surfaces omitted-posts hint for worker and coordinator", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("seeded")]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "seed",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");
  const w1SessionFile = harness.sessionFor("w1").sessionFile;
  await first.emit("session_shutdown", { reason: "reload" });

  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef, parkedOn: 1, readSeq: 1 }),
    member("w1", {
      state: "stopped",
      status: "stopped",
      sessionFile: w1SessionFile,
      workspaceRecord: {
        mode: "inherit",
        path: harness.repo,
        managed: false,
        cleanupPending: false,
        repoRoot: null,
      },
      parkedOn: 1,
      readSeq: 1,
    }),
  ]);
  const lines: string[] = [boardLine({ seq: 1, member: "coordinator", text: "init" })];
  for (let seq = 2; seq <= 31; seq += 1) {
    lines.push(
      boardLine({
        seq,
        member: "w2",
        text: `@w1 @coordinator msg ${seq}`,
        mentions: ["w1", "coordinator"],
      }),
    );
  }
  await writeFile(path.join(harness.swarmDir, "board.jsonl"), boardFile(lines));

  // w1 parks itself, so no silent-worker notice joins the coordinator's capped burst.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", {})]),
    fauxAssistantMessage("caught up"),
  ]);
  const second = await harness.start({ sessionId: harness.sessionId });
  await waitFor(
    () => (harness.prompts.get("w1") ?? []).length,
    (count) => count === 2,
    "w1 revived and prompted on capped unread burst",
  );
  await harness.sessionFor("w1").waitForIdle();

  const workerPrompt = harness.prompts.get("w1")?.at(-1)?.text ?? "";
  assert.match(
    workerPrompt,
    /\(5 older matching posts omitted; use read_board with since < 7 if needed\)/,
  );

  await waitFor(
    () => second.pi.sent.length,
    (count) => count >= 1,
    "coordinator restore wake sent",
  );
  const coordWake = String(second.pi.sent.at(-1)?.message.content ?? "");
  assert.match(
    coordWake,
    /\(5 older matching posts omitted; use read_board with since < 7 if needed\)/,
  );
});

test("a status table clamps the title and caps its rows with active members first", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    ...Array.from({ length: 50 }, (_, index) => member(`s${index}`, { state: "stopped" })),
  ]);
  const instance = await harness.start();
  await instance.call("swarm", { action: "title", title: "t".repeat(500) });

  const result = await instance.call("swarm", { action: "status" });
  const text = result.content[0]?.text ?? "";

  assert.ok(text.includes("t".repeat(120)) && !text.includes("t".repeat(121)));
  assert.match(text, /… \(11 more\)/);
  assert.ok(text.split("\n").length <= 44, text);
  assert.match(text, /coordinator/);
});
