import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { waitFor } from "../runtime/spawn-fixture.ts";
import {
  createExtensionHarness,
  type ExtensionInstance,
  parsePost,
  parseStatus,
} from "./fixture.ts";

const promptsFor = (
  harness: Awaited<ReturnType<typeof createExtensionHarness>>,
  name: string,
): string[] => (harness.prompts.get(name) ?? []).map((entry) => entry.text);

const rows = async (instance: ExtensionInstance) =>
  parseStatus(await instance.call("read_board", { status: true })).members;

const statusRow = async (instance: ExtensionInstance, name: string) =>
  parseStatus(await instance.call("swarm", { action: "status" })).members.find(
    (row) => row.name === name,
  );

test("a mention that lands inside a member's spawn window is delivered after the brief", async (t) => {
  let concurrent: { seq: number; warnings: string[] } | undefined;
  let stateInWindow: string | undefined;
  let instance: ExtensionInstance | undefined;
  const harness = await createExtensionHarness({
    beforeSession: async (request) => {
      if (concurrent !== undefined || request.name !== "w3" || instance === undefined) return;
      stateInWindow = (await statusRow(instance, "w3"))?.state;
      concurrent = parsePost(
        await instance.call("post_message", { text: "@w3 are you up? from the coordinator" }),
      );
    },
  });
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage("holding"),
    fauxAssistantMessage("new job taken"),
    // The window mention's steer continuation takes the second; the settle flush takes this.
    fauxAssistantMessage("settled"),
  ]);

  const started = await harness.start();
  instance = started;

  await instance.call("swarm", {
    action: "add",
    name: "w2",
    brief: "hold the fort",
    model: harness.modelRef,
  });
  await harness.sessionFor("w2").waitForIdle();

  await instance.call("swarm", {
    action: "add",
    name: "w3",
    brief: "start the new job",
    model: harness.modelRef,
  });
  const receipt = (await waitFor(
    () => concurrent,
    (value) => value !== undefined,
    "the concurrent mention",
  )) as { seq: number; warnings: string[] };
  assert.equal(stateInWindow, "spawning");

  await harness.sessionFor("w3").waitForIdle();
  const delivered = promptsFor(harness, "w3").some((text) => text.includes("are you up?"));
  const reported = receipt.warnings.some((warning) => warning.includes("@w3"));
  assert.equal(delivered, !reported);
  assert.equal(
    promptsFor(harness, "w3").filter((text) => text.startsWith("start the new job")).length,
    1,
  );
  const w3 = await waitFor(
    async () => (await rows(instance)).find((row) => row.name === "w3"),
    (row) => row?.state === "waiting",
    "w3 to read waiting",
  );
  assert.equal(w3?.state, "waiting");
});
