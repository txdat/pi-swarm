import assert from "node:assert/strict";
import test from "node:test";
import {
  coordinator,
  createExtensionHarness,
  type ExtensionInstance,
  member,
  toolResult,
  writeRoster,
} from "./fixture.ts";

interface Receipt {
  seq: number;
  mentions: string[];
  warnings: string[];
}

const post = (instance: ExtensionInstance, text: string): Promise<Receipt> =>
  instance.call("post_message", { text }).then((result) => toolResult<Receipt>(result));

test("a mention to a stopped member whose reopen throws returns a warning naming it", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // A member the previous Pi session stopped, running a model the catalogue no longer offers: every
  // reopen of it throws while it resolves the model, so its mention can never be delivered.
  await writeRoster(harness.swarmDir, null, [
    coordinator(),
    member("w1", { state: "stopped", model: "gone/model" }),
  ]);
  const instance = await harness.start();

  const receipt = await post(instance, "@w1 are you there?");

  assert.ok(
    receipt.warnings.some((warning) => warning.includes("@w1") && /reviv|stopped/i.test(warning)),
    `the receipt of the post that triggered the failed revival must name @w1, got ${JSON.stringify(receipt.warnings)}`,
  );
  // The mention was not delivered: the member is still stopped and takes no turn.
  const status = toolResult<{ members: { name: string; state: string }[] }>(
    await instance.call("swarm", { action: "status" }),
  );
  assert.equal(status.members.find((row) => row.name === "w1")?.state, "stopped");
  assert.equal(harness.prompts.get("w1"), undefined);
});
