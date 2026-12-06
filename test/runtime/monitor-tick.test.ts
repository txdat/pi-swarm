import assert from "node:assert/strict";
import test from "node:test";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { addWorker, awaitRow, createSpawnHarness, idle, row } from "./spawn-fixture.ts";

const TICK_PROMPT = "[tick] watchdog probe";

test("only a live idle monitor takes a synthetic prompt", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  let release: () => void = () => undefined;
  harness.respond([
    (_context, options) =>
      new Promise<AssistantMessage>((resolve) => {
        const settle = (text: string) => () => resolve(fauxAssistantMessage(text));
        release = settle("watching");
        options?.signal?.addEventListener("abort", settle("aborted"), { once: true });
      }),
  ]);

  await addWorker(harness, { name: "monitor", brief: "watch the swarm" });
  harness.respond([fauxAssistantMessage("acknowledged")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  const duringBrief = await harness.runtime.tickMonitor("monitor", TICK_PROMPT);
  assert.equal(duringBrief, false);
  assert.deepEqual(
    (harness.prompts.get("monitor") ?? []).map((entry) => entry.text),
    [
      `You are "monitor" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: watch the swarm`,
    ],
  );

  release();
  await idle(harness, "monitor");
  await awaitRow(harness, "monitor", (member) => member.state === "waiting");
  harness.respond([fauxAssistantMessage("tick handled")]);
  const parked = await harness.runtime.tickMonitor("monitor", TICK_PROMPT);
  assert.equal(parked, true);
  const prompts = (harness.prompts.get("monitor") ?? []).map((entry) => entry.text);
  assert.deepEqual(prompts.slice(0, 1), [
    `You are "monitor" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: watch the swarm`,
  ]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]?.startsWith("[tick]"));
  assert.equal((await row(harness, "monitor")).state, "working");
  await idle(harness, "monitor");
  await awaitRow(harness, "monitor", (member) => member.state === "waiting");

  const worker = await harness.runtime.tickMonitor("w1", TICK_PROMPT);
  assert.equal(worker, false);
  assert.deepEqual(
    (harness.prompts.get("w1") ?? []).map((entry) => entry.text),
    [
      `You are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#2 coordinator: work`,
    ],
  );

  await harness.runtime.shutdown(5000);
  const closed = await harness.runtime.tickMonitor("monitor", TICK_PROMPT);
  assert.equal(closed, false);
  assert.equal((harness.prompts.get("monitor") ?? []).length, 2);
});
