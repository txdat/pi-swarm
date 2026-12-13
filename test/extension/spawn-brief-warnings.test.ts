import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { awaitSilentNotice } from "../runtime/spawn-fixture.ts";
import { createExtensionHarness, parseAdded } from "./fixture.ts";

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
  await awaitSilentNotice(harness.swarmDir, "w1");
  await instance.call("swarm", { action: "kill", name: "w1" });

  const added = parseAdded(
    await instance.call("swarm", {
      action: "add",
      name: "w2",
      brief: "take over from @w1 please",
      model: harness.modelRef,
    }),
  );

  assert.equal(added.members[0]?.name, "w2");
  assert.equal(added.members[0]?.briefSeq, 3);
  assert.deepEqual(added.members[0]?.briefWarnings, ["killed mention @w1"]);
  assert.deepEqual(
    (harness.prompts.get("w2") ?? []).map((entry) => entry.text),
    [
      `You are "w2" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#3 coordinator: take over from @w1 please`,
    ],
  );
});
