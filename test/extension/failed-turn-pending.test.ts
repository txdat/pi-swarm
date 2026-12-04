import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { readBoardFile, waitFor } from "../runtime/spawn-fixture.ts";
import { createExtensionHarness, type ExtensionInstance, toolResult } from "./fixture.ts";

interface Receipt {
  seq: number;
  mentions: string[];
  warnings: string[];
}

const post = (instance: ExtensionInstance, text: string): Promise<Receipt> =>
  instance.call("post_message", { text }).then((result) => toolResult<Receipt>(result));

const promptsFor = (
  harness: Awaited<ReturnType<typeof createExtensionHarness>>,
  name: string,
): string[] => (harness.prompts.get(name) ?? []).map((entry) => entry.text);

const row = async (instance: ExtensionInstance, name: string) => {
  const view = toolResult<{
    members: { name: string; state: string; readSeq: number; parkedOn: number | null }[];
  }>(await instance.call("swarm", { action: "status" }));
  return view.members.find((entry) => entry.name === name);
};

test("a post handed over during a turn that then fails is prompted at the next settle", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();

  let midTurn: Receipt | undefined;
  harness.respond([
    async () => {
      // The hand-over lands mid-turn: the member is `working`, so the post is queued in `pending`
      // and recorded as that member's read before the turn that would take it has ended.
      midTurn = await post(instance, "@w1 a note while you work");
      return fauxAssistantMessage("boom", {
        stopReason: "error",
        errorMessage: "quota exhausted",
      });
    },
  ]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "do the first job",
    model: harness.modelRef,
  });
  const receipt = (await waitFor(
    () => midTurn,
    (value) => value !== undefined,
    "the mid-turn post",
  )) as Receipt;
  assert.deepEqual(receipt.warnings, []);
  assert.equal(receipt.seq, 2);

  // The notice is written before the flush, so the row the failure leaves behind is polled for: the
  // flush's own dispatch marks the member `working` again before the queued post's turn ends.
  const notice = await waitFor(
    () => readBoardFile(harness.swarmDir).then((posts) => posts.at(-1)),
    (post) => post?.text.includes("failed and is waiting") === true,
    "the failed-turn notice",
  );
  assert.ok(notice !== undefined);
  const settled = await waitFor(
    () => row(instance, "w1"),
    (view) => view?.state === "waiting",
    "w1 to settle after the failed turn",
  );
  assert.equal(settled?.state, "waiting");
  // It was recorded as taken at hand-over, so the failure must not drop it silently.
  assert.ok(
    (settled?.readSeq ?? 0) >= 2,
    `the hand-over must already be recorded as taken, got readSeq ${settled?.readSeq}`,
  );

  // The failure ended the turn the post was queued behind, so the settle after it owes the post a
  // prompt; the member has nothing else to do and no further hand-over will flush it.
  await waitFor(
    () => promptsFor(harness, "w1").length,
    (count) => count === 2,
    "the queued post's prompt after the failed turn",
  );
  assert.equal(
    promptsFor(harness, "w1").some((text) => text.includes("a note while you work")),
    true,
    `the queued post must be prompted, got ${JSON.stringify(promptsFor(harness, "w1"))}`,
  );
});
