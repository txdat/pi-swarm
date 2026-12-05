import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createSpawnHarness, idle, readBoardFile, type SpawnHarness } from "./spawn-fixture.ts";

test("a spawned session carries the bound swarm tools and its role prompt", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "hello from w1" })]),
    fauxAssistantMessage("posted"),
  ]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  await session.waitForIdle();

  const tools = harness.tools.get("w1") ?? [];
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["swarm", "post_message", "read_board", "swarm_wait"],
  );

  assert.match(session.systemPrompt, /<swarm_worker>/);
  assert.match(session.systemPrompt, /"w1"/);
  assert.match(session.systemPrompt, /<swarm_worker>[\s\S]*"w1"[\s\S]*<\/swarm_worker>/);

  const posts = await readBoardFile(harness.swarmDir);
  const fromWorker = posts.filter((post) => post.member === "w1");
  assert.equal(fromWorker.length, 1);
  assert.equal(fromWorker[0].text, "hello from w1");
});

test("a worker's prompt names its role, channels, spawner, and workspace", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("ready")]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
    channels: ["main", "ops"],
  });
  await idle(harness, "w1");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  assert.match(session.systemPrompt, /You are "w1", a worker in a pi-swarm/);
  assert.match(session.systemPrompt, /Your spawner is "coordinator"/);
  assert.match(session.systemPrompt, /subscribed to channels: main, ops/);
  assert.ok(
    session.systemPrompt.includes(`Your workspace is "inherit" at ${harness.repo}.`),
    session.systemPrompt,
  );
});

test("a worker's static swarm rules precede its own identity in the prompt", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ready")]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await idle(harness, "w1");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  // The static rules are the same text for every worker, so they stay in the shared prompt prefix.
  const identity = session.systemPrompt.indexOf('You are "w1", a worker in a pi-swarm');
  assert.ok(identity >= 0, session.systemPrompt);
  assert.ok(
    session.systemPrompt.indexOf("Call swarm_wait to park") < identity,
    session.systemPrompt,
  );
  assert.ok(
    session.systemPrompt.indexOf("Use post_message and read_board") < identity,
    session.systemPrompt,
  );
});

test("a helper's prompt names the member that spawned it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("working"), fauxAssistantMessage("helper ready")]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.orchestrator.add("w1", { name: "h1", brief: "help", model: "faux/faux-1" });
  await idle(harness, "h1");

  const helper = harness.sessions.get("h1");
  assert.ok(helper !== undefined);
  assert.match(helper.systemPrompt, /You are "h1", a worker in a pi-swarm/);
  assert.match(helper.systemPrompt, /Your spawner is "w1"/);
  assert.match(helper.systemPrompt, /subscribed to channels: main\./);
});

/** One bound tool of a spawned member, taken the way the member's session receives it. */
const boundTool = (harness: SpawnHarness, member: string, name: string): ToolDefinition => {
  const tool = (harness.tools.get(member) ?? []).find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`no ${name} tool for "${member}"`);
  return tool;
};

/**
 * Run one bound tool the way a tool call does and return the text it hands the model. The board
 * tools read none of the call's context, so the call id, the signal, the update callback, and the
 * context are left undefined.
 */
const callTool = async (
  harness: SpawnHarness,
  member: string,
  name: string,
  params: unknown,
): Promise<string> => {
  const output = await boundTool(harness, member, name).execute(
    undefined as never,
    params as never,
    undefined,
    undefined,
    undefined as never,
  );
  return output.content.map((block) => ("text" in block ? block.text : "")).join("");
};

test("read_board hands a post's four fields and no timestamp or mentions", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ready")]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await idle(harness, "w1");
  await harness.board.postMessage({ member: "coordinator", text: "two\nlines" });

  const text = await callTool(harness, "w1", "read_board", {});
  assert.deepEqual(JSON.parse(text), {
    kind: "posts",
    posts: [
      { seq: 1, member: "coordinator", channel: "main", text: "@w1 work" },
      { seq: 2, member: "coordinator", channel: "main", text: "two\nlines" },
    ],
  });
  for (const post of JSON.parse(text).posts as Record<string, unknown>[]) {
    assert.deepEqual(Object.keys(post), ["seq", "member", "channel", "text"]);
  }
  assert.ok(!text.includes('"ts"'), text);
  assert.ok(!text.includes('"mentions"'), text);

  assert.deepEqual(JSON.parse(await callTool(harness, "w1", "read_board", { since: 1 })), {
    kind: "posts",
    posts: [{ seq: 2, member: "coordinator", channel: "main", text: "two\nlines" }],
  });
});

test("swarm_wait hands an unread post's four fields and a park as JSON", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ready")]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await idle(harness, "w1");
  await harness.board.postMessage({ member: "coordinator", text: "@w1 ping" });

  const unread = await callTool(harness, "w1", "swarm_wait", { since: 1 });
  assert.deepEqual(JSON.parse(unread), {
    status: "unread",
    posts: [{ seq: 2, member: "coordinator", channel: "main", text: "@w1 ping" }],
  });
  for (const post of JSON.parse(unread).posts as Record<string, unknown>[]) {
    assert.deepEqual(Object.keys(post), ["seq", "member", "channel", "text"]);
  }
  assert.ok(!unread.includes('"ts"'), unread);
  assert.ok(!unread.includes('"mentions"'), unread);

  assert.equal(
    await callTool(harness, "w1", "swarm_wait", { since: 2 }),
    '{"status":"parked","since":2,"mentionsOnly":true}',
  );
});

test("a worker is told to pass since and not re-read what a wake showed it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ready")]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await idle(harness, "w1");

  const description = boundTool(harness, "w1", "read_board").description;
  assert.ok(description.includes("10 newest visible posts"), description);
  assert.ok(description.includes("since"), description);
  assert.ok(description.includes("#seq"), description);
  assert.ok(description.includes("do not read a post a wake already showed you"), description);
  // The guidance says a wake-delivered post is already read, so no phrasing may send the caller
  // back for the same one.
  const again =
    /read (it|that|this|the post|that post|the message|that message|the same post|the same message)[^.]*again/i;
  assert.ok(!again.test(description), description);

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const start = session.systemPrompt.indexOf("<swarm_worker>");
  const end = session.systemPrompt.indexOf("</swarm_worker>", start);
  assert.ok(start >= 0 && end > start, session.systemPrompt);
  const block = session.systemPrompt.slice(start, end);
  assert.ok(block.includes("#<seq> <member> in <channel>: <text>"), block);
  assert.ok(block.includes("since"), block);
  assert.ok(block.includes("do not read a post a wake already showed you"), block);
  assert.ok(!again.test(block), block);
});
