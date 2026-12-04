import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { waitFor } from "../runtime/spawn-fixture.ts";
import { createExtensionHarness, type ExtensionInstance, toolResult } from "./fixture.ts";

interface Receipt {
  seq: number;
  mentions: string[];
  warnings: string[];
}

interface RosterRow {
  name: string;
  state: string;
  role: string;
  parkedOn: number | null;
  readSeq: number;
  channels: string[];
}

/** The prompts one member's sessions were dispatched, in dispatch order. */
const promptsFor = (
  harness: Awaited<ReturnType<typeof createExtensionHarness>>,
  name: string,
): string[] => (harness.prompts.get(name) ?? []).map((entry) => entry.text);

const rows = async (instance: ExtensionInstance): Promise<RosterRow[]> => {
  const view = toolResult<{ kind: "roster"; members: RosterRow[]; killedCount: number }>(
    await instance.call("read_board", { status: true }),
  );
  return view.members;
};

/** The roster's own state, which `read_board` does not report: it maps `spawning` to `working`. */
const statusRow = async (
  instance: ExtensionInstance,
  name: string,
): Promise<RosterRow | undefined> => {
  const view = toolResult<{ members: RosterRow[] }>(
    await instance.call("swarm", { action: "status" }),
  );
  return view.members.find((row) => row.name === name);
};

test("a mention that lands inside a member's spawn window is reported, not silently accepted", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("holding"), fauxAssistantMessage("new job taken")]);

  // The post lands while the new worker's session is being created, which is the interval in which
  // `spawn` has added the roster row (`spawning`) but has not made it `working`: the brief is posted
  // inside it, so a concurrent mention has no route and its receipt is the only place it can report.
  let concurrent: Receipt | undefined;
  let stateInWindow: string | undefined;
  let instance: ExtensionInstance | undefined;
  const started = await harness.start({
    beforeSession: async (request) => {
      if (concurrent !== undefined || request.name !== "w3" || instance === undefined) return;
      stateInWindow = (await statusRow(instance, "w3"))?.state;
      concurrent = toolResult<Receipt>(
        await instance.call("post_message", { text: "@w3 are you up? from the coordinator" }),
      );
    },
  });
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
  )) as Receipt;
  assert.equal(stateInWindow, "spawning");

  // The issue's outcome: the post is delivered to the member it names, or its receipt says it was
  // not, and exactly one of the two, since a delivered mention must not warn.
  await harness.sessionFor("w3").waitForIdle();
  const delivered = promptsFor(harness, "w3").some((text) => text.includes("are you up?"));
  const reported = receipt.warnings.some((warning) => warning.includes("@w3"));
  assert.equal(
    delivered,
    !reported,
    `a mention inside the spawn window must be delivered or reported, never neither or both: delivered ${JSON.stringify(promptsFor(harness, "w3"))}, warnings ${JSON.stringify(receipt.warnings)}`,
  );
  // Either way the brief keeps its single delivery and is never queued behind the mention.
  assert.equal(promptsFor(harness, "w3").filter((text) => text === "start the new job").length, 1);
  // The settle that writes `waiting` is a fire-and-forget roster update, so it lands just after the
  // SDK reports the session idle; the read polls the way the rest of the extension tests do.
  const w3 = await waitFor(
    async () => (await rows(instance)).find((row) => row.name === "w3"),
    (row) => row?.state === "waiting",
    "w3 to read waiting",
  );
  assert.equal(w3?.state, "waiting");
});
