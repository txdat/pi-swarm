import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  readBoardFile,
  toolResults,
  transcriptText,
  worktrees,
} from "./spawn-fixture.ts";

const MODEL = "faux/faux-1";

test("a fork copies the source worker's conversation", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("w1 finished the first half")]);
  await addWorker(harness, { name: "w1", brief: "start the work" });
  await idle(harness, "w1");

  harness.respond([fauxAssistantMessage("w2 picks up")]);
  const forked = await addWorker(harness, {
    name: "w2",
    brief: "finish the work",
    fork: "w1",
  });
  await idle(harness, "w2");

  const source = harness.sessions.get("w1");
  const copy = harness.sessions.get("w2");
  assert.ok(source !== undefined && copy !== undefined);
  assert.notEqual(copy.sessionFile, source.sessionFile);
  assert.ok(typeof copy.sessionFile === "string");
  await stat(copy.sessionFile);

  // The forked worker starts from the source's transcript, not from an empty session.
  const user = transcriptText(copy, "user");
  assert.deepEqual(user, ["start the work", "finish the work"]);
  assert.deepEqual(transcriptText(copy, "assistant"), [
    "w1 finished the first half",
    "w2 picks up",
  ]);

  assert.deepEqual(
    forked.members.map((member) => member.name),
    ["w2"],
  );
  const w2 = await awaitRow(harness, "w2", (member) => member.state === "waiting");
  assert.deepEqual(
    { role: w2.role, spawner: w2.spawner, depth: w2.depth, state: w2.state },
    { role: "worker", spawner: "coordinator", depth: 1, state: "waiting" },
  );
});

test("a fork settles an unresolved tool call on the source's trailing leaf", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  // A source that stops mid call: the assistant asked for a tool and no result was ever recorded,
  // which is what the in-flight `swarm(add, fork=...)` caller looks like.
  const source = SessionManager.create(harness.repo, harness.sessionDir);
  source.appendMessage({ role: "user", content: "unfinished work", timestamp: Date.now() });
  const inFlight = fauxToolCall("swarm", { action: "add", name: "w2" }, { id: "tool:in-flight" });
  source.appendMessage(fauxAssistantMessage([inFlight]));
  const sourceFile = source.getSessionFile();
  assert.ok(typeof sourceFile === "string");
  await stat(sourceFile);
  assert.deepEqual(source.getBranch().at(-1)?.type, "message");

  await harness.roster.add({ name: "src", spawner: "coordinator", model: MODEL });
  await harness.roster.update("src", { state: "stopped", sessionFile: sourceFile });

  harness.respond([fauxAssistantMessage("carrying on")]);
  await addWorker(harness, { name: "w2", brief: "continue the call", fork: "src" });
  await idle(harness, "w2");

  const copy = harness.sessions.get("w2");
  assert.ok(copy !== undefined);
  const settled = toolResults(copy).filter((result) => result.toolCallId === "tool:in-flight");
  assert.equal(settled.length, 1);
  assert.match(settled[0].text, /swarm/);
  assert.deepEqual(transcriptText(copy, "user"), ["unfinished work", "continue the call"]);

  // The fork ran a turn, so the settled leaf was a valid request for the provider.
  await awaitRow(harness, "w2", (member) => member.state === "waiting");
});

test("a fork from an unpersisted session fails before any workspace or roster row", async (t) => {
  const sessions = new Map<string, AgentSession>();
  const harness = await createSpawnHarness({
    coordinatorSessionFile: () => undefined,
    // `--no-session`: the worker's session has neither a file nor a file to fork from.
    createSession: async (request) => {
      const result = await createAgentSession({
        ...request.options,
        sessionManager: SessionManager.inMemory(request.options.cwd),
      });
      sessions.set(request.name, result.session);
      return result;
    },
  });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("in memory only")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await sessions.get("w1")?.waitForIdle();
  const postsBefore = await readBoardFile(harness.swarmDir);

  await assert.rejects(
    addWorker(harness, { name: "w2", brief: "x", fork: "w1", workspace: "share" }),
    /no persisted session file/,
  );
  await assert.rejects(
    addWorker(harness, { name: "w3", brief: "x", fork: "coordinator", workspace: "share" }),
    /no persisted session file/,
  );
  await assert.rejects(
    addWorker(harness, { name: "w4", brief: "x", fork: "nobody", workspace: "share" }),
    /unknown member "nobody"/,
  );

  assert.deepEqual(await worktrees(harness.repo), []);
  const rows = await harness.orchestrator.status("coordinator");
  assert.deepEqual(
    rows.members.map((member) => member.name),
    ["coordinator", "w1"],
  );
  assert.deepEqual(await readBoardFile(harness.swarmDir), postsBefore);
});

test("a fork of the coordinator uses the host session's file", async (t) => {
  let hostFile: string | undefined;
  const harness = await createSpawnHarness({ coordinatorSessionFile: () => hostFile });
  t.after(harness.cleanup);

  // The host's own session: the extension hands the orchestrator the file pi is writing.
  const host = SessionManager.create(harness.repo, harness.sessionDir);
  host.appendMessage({ role: "user", content: "the coordinator's request", timestamp: Date.now() });
  host.appendMessage(fauxAssistantMessage("the coordinator's plan"));
  assert.ok(typeof host.getSessionFile() === "string");
  hostFile = host.getSessionFile();

  harness.respond([fauxAssistantMessage("worker continues")]);
  await addWorker(harness, { name: "w1", brief: "take it from here", fork: "coordinator" });
  await idle(harness, "w1");

  const copy = harness.sessions.get("w1");
  assert.ok(copy !== undefined);
  assert.deepEqual(transcriptText(copy, "user"), [
    "the coordinator's request",
    "take it from here",
  ]);
  assert.deepEqual(transcriptText(copy, "assistant"), [
    "the coordinator's plan",
    "worker continues",
  ]);
});
