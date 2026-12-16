import assert from "node:assert/strict";
import { rm, stat } from "node:fs/promises";
import test from "node:test";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { addWorker, awaitRow, createSpawnHarness, idle, row, waitFor } from "./spawn-fixture.ts";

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

test("tickMonitor revives a stopped monitor and dispatches the tick prompt", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("watching")]);
  await addWorker(harness, { name: "monitor", brief: "watch the swarm" });
  await idle(harness, "monitor");
  await awaitRow(harness, "monitor", (member) => member.state === "waiting");
  const firstSession = harness.sessions.get("monitor");
  assert.ok(firstSession !== undefined);

  await harness.runtime.dispose();
  await harness.roster.update("monitor", { status: "stopped" });
  assert.equal((await row(harness, "monitor")).state, "stopped");

  harness.respond([fauxAssistantMessage("revived and checking")]);
  const taken = await harness.runtime.tickMonitor("monitor", TICK_PROMPT);
  assert.equal(taken, true);

  const reopened = harness.sessions.get("monitor");
  assert.ok(reopened !== undefined && reopened !== firstSession);
  await waitFor(
    () => (harness.prompts.get("monitor") ?? []).length,
    (count) => count === 1,
    "the revived tick prompt",
  );
  assert.equal(harness.prompts.get("monitor")?.[0]?.text, TICK_PROMPT);
  await idle(harness, "monitor");
  await awaitRow(harness, "monitor", (member) => member.state === "waiting");
});

test("tickMonitor returns false without throwing when maxLiveWorkers blocks revival", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 1 });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("watching")]);
  await addWorker(harness, { name: "monitor", brief: "watch the swarm" });
  await idle(harness, "monitor");
  await awaitRow(harness, "monitor", (member) => member.state === "waiting");

  await harness.runtime.dispose();
  await harness.roster.update("monitor", { status: "stopped" });

  harness.respond([fauxAssistantMessage("working")]);
  await addWorker(harness, { name: "w1", brief: "take the only slot" });
  await idle(harness, "w1");

  const taken = await harness.runtime.tickMonitor("monitor", TICK_PROMPT);
  assert.equal(taken, false);
  assert.equal((await row(harness, "monitor")).state, "stopped");
});

test("a tick reviving a monitor across shutdown is drained and posts nothing afterwards (F37)", async (t) => {
  let fail: (error: Error) => void = () => undefined;
  let blocking = false;
  let blocked = false;
  const harness = await createSpawnHarness({
    createSession: async (request) => {
      if (blocking) {
        blocked = true;
        await new Promise<void>((_, reject) => {
          fail = reject;
        });
      }
      return createAgentSession(request.options);
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("watching")]);
  await addWorker(harness, { name: "monitor", brief: "watch the swarm" });
  await awaitRow(harness, "monitor", (member) => member.state === "waiting");
  await harness.runtime.dispose();
  await harness.roster.update("monitor", { status: "stopped" });
  blocking = true;

  const tick = harness.runtime.tickMonitor("monitor", TICK_PROMPT);
  await waitFor(
    () => blocked,
    (value) => value,
    "the blocked revival",
  );
  const started = performance.now();
  await harness.runtime.shutdown(150);
  assert.ok(performance.now() - started >= 100, "shutdown waited for the in-flight tick");
  await harness.board.close();
  await rm(harness.swarmDir, { recursive: true, force: true });
  fail(new Error("boom"));

  assert.equal(await tick, false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await assert.rejects(stat(harness.swarmDir), { code: "ENOENT" });
});
