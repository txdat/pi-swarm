import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  row,
  type SpawnHarness,
  toolResults,
  waitFor,
} from "./spawn-fixture.ts";

const MODEL = "faux/faux-1";
const ALT = "faux/faux-2";

test("a coordinator switch without a name switches the coordinator's own model", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const switched = await harness.actions.model("coordinator", { model: ALT });
  assert.deepEqual(switched, {
    name: "coordinator",
    model: ALT,
    state: "waiting",
    switched: "coordinator",
  });
  assert.deepEqual(harness.coordinatorSwitches, [ALT]);
  assert.equal(harness.roster.get("coordinator")?.model, ALT);
  assert.deepEqual(harness.rosterUpdates, ["coordinator"]);
  assert.equal((await harness.actions.models("coordinator")).current, ALT);

  const refusing = await createSpawnHarness({ setCoordinatorModel: () => false });
  t.after(refusing.cleanup);
  await assert.rejects(refusing.actions.model("coordinator", { model: ALT }), /credentials/);
  assert.equal(refusing.roster.get("coordinator")?.model, MODEL);
});

test("a coordinator switch whose host already recorded the row writes it once", async (t) => {
  let harness: SpawnHarness | undefined;
  const created = await createSpawnHarness({
    setCoordinatorModel: async (ref) => {
      if (harness === undefined) throw new Error("the harness is not ready");
      await harness.roster.update("coordinator", { model: ref });
      return true;
    },
  });
  harness = created;
  t.after(created.cleanup);

  const switched = await created.actions.model("coordinator", { model: ALT });

  assert.equal(switched.switched, "coordinator");
  assert.deepEqual(created.rosterUpdates, ["coordinator"]);
  assert.equal(created.roster.get("coordinator")?.model, ALT);
});

test("a worker's own switch mid-turn changes only its model", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm", { action: "model", model: ALT })]),
    fauxAssistantMessage("switched, carrying on"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  assert.equal(session.model?.id, "faux-2");

  const confirmation = toolResults(session).find((result) =>
    result.text.includes(`model w1: ${ALT}`),
  );
  assert.ok(confirmation !== undefined, "the tool result confirms the self switch");
  assert.match(confirmation.text, /\(working, self\)/);

  assert.equal(harness.roster.get("w1")?.model, ALT);
  assert.equal(harness.roster.get("coordinator")?.model, MODEL);
  assert.deepEqual(harness.coordinatorSwitches, []);
  assert.equal((harness.prompts.get("w1") ?? []).length, 1);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
});

test("switching a waiting worker switches its session and wakes it to resume", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })])]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  harness.respond([fauxAssistantMessage("resumed on the new model")]);
  const switched = await harness.actions.model("coordinator", { name: "w1", model: ALT });
  assert.deepEqual(switched, { name: "w1", model: ALT, state: "working", switched: "waiting" });
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  assert.equal(session.model?.id, "faux-2");
  assert.deepEqual(
    harness.roster.members().map((member) => [member.name, member.model]),
    [
      ["coordinator", MODEL],
      ["w1", ALT],
    ],
  );

  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].text, /faux\/faux-2/);
  assert.equal(
    (dispatched[1].options as { expandPromptTemplates?: boolean }).expandPromptTemplates,
    false,
  );
  assert.ok(dispatched[1].text.includes("Continue"));
});

test("omitted model defaults to caller's model and switching a stopped worker persists for next revival", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.runtime.dispose();
  await harness.roster.update("w1", { status: "stopped" });
  assert.equal(harness.roster.get("w1")?.status, "stopped");

  await harness.actions.model("coordinator", { model: ALT });
  const switched = await harness.actions.model("coordinator", { name: "w1" });
  assert.deepEqual(switched, { name: "w1", model: ALT, state: "stopped", switched: "stopped" });
  assert.equal(harness.roster.get("w1")?.model, ALT);
});

test("a switch outside the caller's own helpers or a waiting target is refused", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.respond([
    async () => {
      await gate;
      return fauxAssistantMessage("w1 done");
    },
    fauxAssistantMessage("w2 done"),
  ]);
  await addWorker(harness, { name: "w1", brief: "a" });
  await addWorker(harness, { name: "w2", brief: "b" });
  await idle(harness, "w2");

  await assert.rejects(
    harness.actions.model("w2", { name: "w1", model: ALT }),
    /may not switch the model/,
  );
  await assert.rejects(harness.actions.model("coordinator", { name: "w1", model: ALT }), /working/);
  await assert.rejects(
    harness.actions.model("coordinator", { name: "w2", model: "nope/missing" }),
    /nope\/missing/,
  );

  release();
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  assert.equal((await row(harness, "w1")).model, MODEL);
  assert.equal((await row(harness, "w2")).model, MODEL);
  assert.equal((harness.prompts.get("w1") ?? []).length, 1);
});

test("a mention that lands during a switch is delivered, not aborted", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness.respond([
    fauxAssistantMessage("standing by"),
    async () => {
      await held;
      return fauxAssistantMessage("handled the mention");
    },
  ]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const setModel = session.setModel.bind(session);
  session.setModel = async (model) => {
    await setModel(model);
    await harness.runtime.post("coordinator", "@w1 urgent");
  };

  await harness.actions.model("coordinator", { name: "w1", model: ALT });
  release();
  await idle(harness, "w1");

  const prompts = (harness.prompts.get("w1") ?? []).map((entry) => entry.text);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? "", /@w1 urgent/);
  assert.equal(harness.roster.get("w1")?.status, "active");
});

test("a :<thinking> suffix sets a spawned worker's thinking level over workerThinkingLevel", async (t) => {
  const harness = await createSpawnHarness({ workerThinkingLevel: "low" });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
  await addWorker(harness, { name: "w1", brief: "work", model: `${ALT}:high` });
  await addWorker(harness, { name: "w2", brief: "work", model: ALT });
  await idle(harness, "w1");
  await idle(harness, "w2");

  assert.equal(harness.options.get("w1")?.thinkingLevel, "high");
  assert.equal(harness.sessions.get("w1")?.thinkingLevel, "high");
  assert.equal(harness.sessions.get("w1")?.model?.id, "faux-2");
  assert.equal(harness.roster.get("w1")?.model, `${ALT}:high`);
  assert.equal(harness.options.get("w2")?.thinkingLevel, "low");
});

test("a suffix that is not a thinking level stays part of the model id", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  await assert.rejects(
    addWorker(harness, { name: "w1", brief: "work", model: `${ALT}:turbo` }),
    /faux\/faux-2:turbo/,
  );
  assert.equal(harness.roster.get("w1"), undefined);
});

test("switching a waiting worker with a suffix applies the thinking level after the model", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  harness.respond([fauxAssistantMessage("resumed")]);
  const switched = await harness.actions.model("coordinator", {
    name: "w1",
    model: `${ALT}:minimal`,
  });
  assert.equal(switched.model, `${ALT}:minimal`);
  await idle(harness, "w1");

  const session = harness.sessions.get("w1");
  assert.equal(session?.model?.id, "faux-2");
  assert.equal(session?.thinkingLevel, "minimal");
  assert.equal(harness.roster.get("w1")?.model, `${ALT}:minimal`);
});

test("a stopped worker switched with a suffix revives at that thinking level", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const firstSession = harness.sessions.get("w1");
  await harness.runtime.dispose();
  await harness.roster.update("w1", { status: "stopped" });

  const switched = await harness.actions.model("coordinator", { name: "w1", model: `${ALT}:high` });
  assert.equal(switched.switched, "stopped");
  assert.equal(harness.roster.get("w1")?.model, `${ALT}:high`);

  harness.respond([fauxAssistantMessage("back")]);
  await harness.runtime.post("coordinator", "@w1 resume");
  await waitFor(
    () => harness.sessions.get("w1") !== firstSession,
    (reopened) => reopened,
    "the revived session",
  );
  await idle(harness, "w1");
  const reopened = harness.sessions.get("w1");
  assert.equal(reopened?.model?.id, "faux-2");
  assert.equal(reopened?.thinkingLevel, "high");
});

test("a coordinator switch with a suffix hands the full reference to the host and records the bare model", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const switched = await harness.actions.model("coordinator", { model: `${ALT}:high` });
  assert.equal(switched.model, `${ALT}:high`);
  assert.deepEqual(harness.coordinatorSwitches, [`${ALT}:high`]);
  assert.equal(harness.roster.get("coordinator")?.model, ALT);
});

test("a switch without a suffix leaves Pi's thinking level, ignoring workerThinkingLevel", async (t) => {
  const harness = await createSpawnHarness({ workerThinkingLevel: "low" });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await addWorker(harness, { name: "w1", brief: "work", model: `${ALT}:high` });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  harness.respond([fauxAssistantMessage("resumed")]);
  await harness.actions.model("coordinator", { name: "w1", model: ALT });
  await idle(harness, "w1");
  // No Pi default in the test agentDir, so `setModel` keeps the current level, as before suffixes.
  assert.equal(harness.sessions.get("w1")?.thinkingLevel, "high");
  assert.equal(harness.roster.get("w1")?.model, ALT);
});

test("switchModel rejects once runtime.shutdown() has run (F89)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const modelBefore = harness.roster.get("w1")?.model;
  await harness.runtime.shutdown(1000);
  await assert.rejects(
    () => harness.runtime.switchModel("coordinator", "w1", ALT),
    /shutting down/,
  );
  assert.equal(harness.roster.get("w1")?.model, modelBefore);
});

test("runtime.shutdown() drains an in-flight switchModel before resolving (F89)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  let enteredSetModel!: () => void;
  const setModelEntered = new Promise<void>((resolve) => {
    enteredSetModel = resolve;
  });
  let releaseSetModel!: () => void;
  const setModelGate = new Promise<void>((resolve) => {
    releaseSetModel = resolve;
  });
  const originalSetModel = session.setModel.bind(session);
  session.setModel = async (model) => {
    enteredSetModel();
    await setModelGate;
    return originalSetModel(model);
  };

  const switching = harness.runtime.switchModel("coordinator", "w1", ALT);
  await setModelEntered;
  let shutdownDone = false;
  const shuttingDown = harness.runtime.shutdown(1000).then(() => {
    shutdownDone = true;
  });
  // Yield a few microtasks: shutdown must stay pending until the tracked switch settles.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(shutdownDone, false);

  releaseSetModel();
  await assert.rejects(() => switching, /shutting down/);
  await shuttingDown;
  assert.equal(shutdownDone, true);
  assert.equal(harness.roster.get("w1")?.status, "stopped");
});
