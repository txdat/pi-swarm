import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createSpawnHarness, idle, readBoardFile } from "./spawn-fixture.ts";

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
