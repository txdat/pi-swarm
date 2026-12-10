import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  row,
  type SpawnHarness,
  transcriptText,
} from "./spawn-fixture.ts";

const settledWorker = async (harness: SpawnHarness): Promise<void> => {
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "go" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
};

const promptCounts = (harness: SpawnHarness): Record<string, number> =>
  Object.fromEntries([...harness.prompts].map(([name, list]) => [name, list.length]));

test("transcript copies a live worker's session and returns nothing for non-live members", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  await settledWorker(harness);

  const commits = harness.commits.length;
  const prompts = promptCounts(harness);
  const states = (await harness.actions.status("coordinator")).members.map((m) => [
    m.name,
    m.state,
  ]);

  const first = harness.runtime.transcript("w1");
  assert.ok(first !== undefined);
  assert.equal(first.sessionId, harness.sessions.get("w1")?.sessionId);
  assert.deepEqual(
    first.messages.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.deepEqual(transcriptText(harness.sessions.get("w1") as never, "assistant"), [
    "standing by",
  ]);
  const assistant = first.messages[1];
  assert.ok(assistant?.role === "assistant");
  assert.equal(
    assistant.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    "standing by",
  );
  assert.equal(first.streaming, undefined);
  assert.equal(first.pendingToolCalls.size, 0);

  assert.equal(harness.runtime.transcript("coordinator"), undefined);
  assert.equal(harness.runtime.transcript("nobody"), undefined);

  first.messages.push(first.messages[0] as never);
  assert.equal(harness.runtime.transcript("w1")?.messages.length, 2);

  assert.equal(harness.commits.length, commits);
  assert.deepEqual(promptCounts(harness), prompts);
  assert.deepEqual(
    (await harness.actions.status("coordinator")).members.map((m) => [m.name, m.state]),
    states,
  );
});

test("observe delivers a live worker's events until unsubscribed and nothing for stopped members", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  await settledWorker(harness);

  const seen: string[] = [];
  const record = (event: AgentSessionEvent): void => {
    seen.push(event.type);
  };
  const before = harness.commits.length;
  const unsubscribe = harness.runtime.observe("w1", record);
  assert.ok(unsubscribe !== undefined);
  assert.equal(harness.commits.length, before);

  harness.respond([fauxAssistantMessage("again")]);
  await harness.runtime.post("coordinator", "@w1 ping");
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const beforeUnsubscribe = harness.commits.length;
  for (const type of ["agent_start", "message_end", "agent_end"]) {
    assert.ok(seen.includes(type), `no ${type} event in ${seen.join(",")}`);
  }
  unsubscribe();
  assert.equal(harness.commits.length, beforeUnsubscribe);

  const delivered = seen.length;
  harness.respond([fauxAssistantMessage("third")]);
  await harness.runtime.post("coordinator", "@w1 ping2");
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(seen.length, delivered);

  await harness.runtime.shutdown(200);
  assert.equal(harness.runtime.observe("w1", record), undefined);
  assert.equal(harness.runtime.transcript("w1"), undefined);
});

test("a throwing listener does not break the runtime's own handling of the events", async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", onRejection);
  t.after(() => {
    process.off("unhandledRejection", onRejection);
  });
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  await settledWorker(harness);

  const unsubscribe = harness.runtime.observe("w1", () => {
    throw new Error("display bug");
  });
  assert.ok(unsubscribe !== undefined);
  harness.respond([fauxAssistantMessage("ok")]);
  await harness.runtime.post("coordinator", "@w1 ping");
  await idle(harness, "w1");
  const settled = await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(settled.parkedMode, "mentions");
  assert.equal(settled.parkedOn, harness.board.head());
  assert.deepEqual(transcriptText(harness.sessions.get("w1") as never, "assistant").at(-1), "ok");
  assert.equal((await row(harness, "w1")).state, "waiting");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rejections, []);
  unsubscribe();
});

test("liveSessionId names a live worker's session without copying it, and nothing once it is gone", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  await settledWorker(harness);

  assert.equal(harness.runtime.liveSessionId("w1"), harness.sessions.get("w1")?.sessionId);
  assert.equal(harness.runtime.liveSessionId("coordinator"), undefined);
  assert.equal(harness.runtime.liveSessionId("nobody"), undefined);
  await harness.actions.kill("coordinator", "w1");
  assert.equal(harness.runtime.liveSessionId("w1"), undefined);
});
