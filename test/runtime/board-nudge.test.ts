import assert from "node:assert/strict";
import test from "node:test";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createSpawnHarness, readBoardFile, type SpawnHarness, waitFor } from "./spawn-fixture.ts";

const NOTICE = "[board] New posts mention you.";

const notices = (context: Context): number =>
  context.messages.filter((message) => JSON.stringify(message).includes(NOTICE)).length;

const settled = (harness: SpawnHarness): Promise<unknown> =>
  waitFor(
    () => harness.roster.get("w1")?.state === "waiting" && harness.board.isParked("w1"),
    (idle) => idle,
    "w1 to park",
  );

const spawn = (harness: SpawnHarness): Promise<unknown> =>
  harness.actions.add("coordinator", { name: "w1", brief: "work" });

test("a busy worker is told of new mentions before its next request and reads them once", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  let first = 0;
  let atNextRequest = 0;
  let afterRead = "";
  harness.respond([
    async () => {
      first = (await harness.actions.post("coordinator", "@w1 changed A")).seq;
      await harness.actions.post("coordinator", "@w1 changed B");
      return fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], {
        stopReason: "toolUse",
      });
    },
    (context) => {
      atNextRequest = notices(context);
      assert.ok(JSON.stringify(context.messages).includes(`since: ${first - 1}`));
      return fauxAssistantMessage(
        [fauxToolCall("read_board", { since: first - 1, addressed_only: true })],
        { stopReason: "toolUse" },
      );
    },
    (context) => {
      afterRead = JSON.stringify(context.messages.at(-1));
      return fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] @coordinator" })], {
        stopReason: "toolUse",
      });
    },
    fauxAssistantMessage("finished"),
  ]);
  await spawn(harness);
  await settled(harness);

  assert.equal(atNextRequest, 1, "two posts share one notice");
  assert.match(afterRead, /changed A[\s\S]*changed B/);
  assert.equal(harness.prompts.get("w1")?.length, 1, "read posts start no extra turn");
});

test("a worker that ignores the notice still gets the post when it settles", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([
    async () => {
      await harness.actions.post("coordinator", "@w1 changed");
      return fauxAssistantMessage("almost done");
    },
    fauxAssistantMessage("ignored"),
    fauxAssistantMessage("handled"),
  ]);
  await spawn(harness);
  await waitFor(
    () => harness.prompts.get("w1")?.length ?? 0,
    (count) => count === 2,
    "the settle delivery",
  );
  await settled(harness);

  assert.match(harness.prompts.get("w1")?.[1]?.text ?? "", /@w1 changed/);
});

test("a post that does not mention the busy worker sends no notice", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  let seen = -1;
  harness.respond([
    async () => {
      await harness.actions.post("coordinator", "status only");
      return fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], {
        stopReason: "toolUse",
      });
    },
    (context) => {
      seen = notices(context);
      return fauxAssistantMessage("finished");
    },
  ]);
  await spawn(harness);
  await settled(harness);

  assert.equal(seen, 0);
  assert.equal(harness.prompts.get("w1")?.length, 1);
});

test("a failed run that continues from a queued notice is not reported as a failure", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([
    async () => {
      await harness.actions.post("coordinator", "@w1 changed");
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "429 rate limit exceeded",
      });
    },
    fauxAssistantMessage("recovered"),
    fauxAssistantMessage("handled"),
  ]);
  await spawn(harness);
  await waitFor(
    () => harness.prompts.get("w1")?.length ?? 0,
    (count) => count === 2,
    "the settle delivery",
    8000,
  );
  await settled(harness);

  const board = await readBoardFile(harness.swarmDir);
  assert.equal(
    board.some((post) => post.text.includes('worker "w1" failed')),
    false,
  );
});

test("a retried request does not repeat a notice, and a later post still gets its own", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  let onRetry = -1;
  let afterLater = -1;
  const readFile = () =>
    fauxAssistantMessage([fauxToolCall("read", { path: "README.md" })], { stopReason: "toolUse" });
  harness.respond([
    async () => {
      await harness.actions.post("coordinator", "@w1 first");
      return readFile();
    },
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit exceeded" }),
    async (context) => {
      onRetry = notices(context);
      await harness.actions.post("coordinator", "@w1 second");
      return readFile();
    },
    (context) => {
      afterLater = notices(context);
      return fauxAssistantMessage("finished");
    },
    fauxAssistantMessage("handled"),
  ]);
  await spawn(harness);
  await waitFor(
    () => harness.prompts.get("w1")?.length ?? 0,
    (count) => count === 2,
    "the settle delivery",
    8000,
  );
  await settled(harness);

  assert.equal(onRetry, 1, "the retry repeats no notice");
  assert.equal(afterLater, 2, "a new mention is announced");
});
