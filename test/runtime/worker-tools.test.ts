import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { readBoardFile } from "./spawn-fixture.ts";
import { createSpawnHarness } from "./spawn-fixture.ts";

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
  assert.ok(session.systemPrompt.trimEnd().endsWith("</swarm_worker>"));

  const posts = await readBoardFile(harness.swarmDir);
  const fromWorker = posts.filter((post) => post.member === "w1");
  assert.equal(fromWorker.length, 1);
  assert.equal(fromWorker[0].text, "hello from w1");
});
