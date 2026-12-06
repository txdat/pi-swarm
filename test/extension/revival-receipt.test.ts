import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { BoardStore } from "../../src/board/board-store.ts";
import {
  coordinator,
  createExtensionHarness,
  type ExtensionInstance,
  member,
  parsePost,
  parseStatus,
  writeRoster,
} from "./fixture.ts";

type PostInput = Parameters<BoardStore["postMessage"]>[0];

const post = (instance: ExtensionInstance, text: string) =>
  instance.call("post_message", { text }).then(parsePost);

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
  const status = parseStatus(await instance.call("swarm", { action: "status" }));
  assert.equal(status.members.find((row) => row.name === "w1")?.state, "stopped");
  assert.equal(harness.prompts.get("w1"), undefined);
});

test("a receipt survives a notice that could not be written", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator(),
    member("w1", { state: "stopped", model: "gone/model" }),
  ]);
  // The failed revival's notice is the failed member's own board post, so failing that one append
  // leaves the mention's append as the only write that succeeded, which is the case the receipt of
  // that mention has to survive: a post that holds a committed seq is never a failed tool call.
  const append = BoardStore.prototype.postMessage;
  BoardStore.prototype.postMessage = function (this: BoardStore, input: PostInput) {
    if (input.member === "w1") {
      return Promise.reject(new Error("board write failed: simulated ENOSPC"));
    }
    return append.call(this, input);
  };
  t.after(() => {
    BoardStore.prototype.postMessage = append;
  });
  const instance = await harness.start();

  const receipt = await post(instance, "@w1 are you there?");

  const lines = (await readFile(path.join(harness.swarmDir, "board.jsonl"), "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { seq: number; member: string; mentions: string[] });
  assert.ok(
    lines.some(
      (line) =>
        line.seq === receipt.seq && line.member === "coordinator" && line.mentions.includes("w1"),
    ),
    `the receipt must report the seq the board committed for its post, got ${receipt.seq} from ${JSON.stringify(lines)}`,
  );
  // The notice that could not be written is still a failed revival: the member takes no turn.
  assert.equal(harness.prompts.get("w1"), undefined);
});
