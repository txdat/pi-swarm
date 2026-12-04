import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createExtensionHarness, toolResult } from "./fixture.ts";

interface AddResult {
  members: { name: string; briefSeq: number; briefWarnings?: string[] }[];
}

test("the swarm(add) tool result carries the brief's warnings", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first done"), fauxAssistantMessage("takeover done")]);
  const instance = await harness.start();

  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await instance.call("swarm", { action: "kill", name: "w1" });

  const added = toolResult<AddResult>(
    await instance.call("swarm", {
      action: "add",
      name: "w2",
      brief: "take over from @w1 please",
      model: harness.modelRef,
    }),
  );

  assert.equal(added.members[0]?.name, "w2");
  assert.equal(added.members[0]?.briefSeq, 2);
  // The brief is handed to w2 by the spawn itself, so its own mention is never reported as
  // undelivered; only the mention of the killed member is a warning that has to reach the caller.
  assert.deepEqual(added.members[0]?.briefWarnings, ["killed mention @w1"]);
  assert.deepEqual(
    (harness.prompts.get("w2") ?? []).map((entry) => entry.text),
    ["take over from @w1 please"],
  );
});

test("the swarm(add) tool result carries a warning the post observer added", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first done"), fauxAssistantMessage("ops done")]);
  const instance = await harness.start();

  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  const added = toolResult<AddResult>(
    await instance.call("swarm", {
      action: "add",
      name: "w2",
      brief: "take over from @w1 please",
      channels: ["ops"],
      model: harness.modelRef,
    }),
  );

  assert.equal(added.members[0]?.name, "w2");
  assert.deepEqual(added.members[0]?.briefWarnings, [
    'mention @w1 not delivered: the post is on channel "ops", which @w1 does not see',
  ]);
  assert.deepEqual(
    (harness.prompts.get("w1") ?? []).map((entry) => entry.text),
    ["work"],
  );
});
