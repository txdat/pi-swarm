import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { exists } from "../../src/workspace/workspace-manager.ts";
import { addWorker, awaitRow, createSpawnHarness, idle, waitFor } from "./spawn-fixture.ts";

test("killing a worker closes its session before removing its workspace", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const workspacePath = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(workspacePath !== undefined);
  let disposes = 0;
  let existedAtDispose: boolean | undefined;
  const originalDispose = session.dispose.bind(session);
  session.dispose = () => {
    disposes += 1;
    existedAtDispose = existsSync(workspacePath);
    originalDispose();
  };

  await harness.actions.kill("coordinator", "w1");

  assert.equal(disposes, 1);
  assert.equal(existedAtDispose, true);
  assert.equal(await exists(workspacePath), false);
  const killedRow = harness.roster.get("w1");
  assert.equal(killedRow?.status, "killed");
  assert.equal(killedRow?.workspaceRecord?.cleanupPending, false);
});

test("shutdown stays bounded and disposes the session once when abort never settles", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  let disposes = 0;
  session.abort = () => new Promise<void>(() => undefined);
  const originalDispose = session.dispose.bind(session);
  session.dispose = () => {
    disposes += 1;
    originalDispose();
  };

  const startedAt = performance.now();
  await harness.runtime.shutdown(200);
  const elapsed = performance.now() - startedAt;

  assert.ok(elapsed >= 150, `shutdown took ${elapsed} ms`);
  assert.ok(elapsed < 2000, `shutdown took ${elapsed} ms`);
  assert.equal(disposes, 1);
  const persisted = JSON.parse(
    await readFile(path.join(harness.swarmDir, "roster.json"), "utf8"),
  ) as { members: { name: string; status: string }[] };
  assert.equal(persisted.members.find((member) => member.name === "w1")?.status, "stopped");
});

test("hibernating a done worker disposes its session once and a mention revives it from the same file", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] ok" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const firstSession = harness.sessions.get("w1");
  assert.ok(firstSession !== undefined);
  const sessionFile = harness.roster.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");
  let disposes = 0;
  const originalDispose = firstSession.dispose.bind(firstSession);
  firstSession.dispose = () => {
    disposes += 1;
    originalDispose();
  };
  harness.respond([fauxAssistantMessage("back again")]);

  assert.equal(await harness.runtime.reclaimSlots(1), 1);
  assert.equal(harness.roster.get("w1")?.state, "stopped");
  assert.equal(disposes, 1);

  await harness.runtime.post("coordinator", "@w1 again");
  const revived = await waitFor(
    () => harness.sessions.get("w1"),
    (session) => session !== undefined && session !== firstSession,
    "the revived session",
  );
  assert.ok(revived !== undefined);
  await waitFor(
    () => harness.prompts.get("w1") ?? [],
    (prompts) => prompts.some((entry) => entry.text.includes("again")),
    "the revived turn's prompt",
  );
  await idle(harness, "w1");
  assert.equal(revived.sessionFile, sessionFile);
});

test("switching a waiting worker with a thinking suffix applies the model and level before its next prompt", async (t) => {
  const harness = await createSpawnHarness({
    models: [{ id: "faux-1" }, { id: "faux-2", reasoning: true }],
  });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const recorded: { model: string | undefined; thinkingLevel: string }[] = [];
  const originalPrompt = session.prompt.bind(session);
  session.prompt = (text: string, promptOptions?: Parameters<AgentSession["prompt"]>[1]) => {
    recorded.push({ model: session.model?.id, thinkingLevel: session.thinkingLevel });
    return originalPrompt(text, promptOptions);
  };
  harness.respond([fauxAssistantMessage("resumed")]);

  await harness.actions.model("coordinator", { name: "w1", model: "faux-2:high" });
  await idle(harness, "w1");

  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0], { model: "faux-2", thinkingLevel: "high" });
});
