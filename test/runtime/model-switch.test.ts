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
} from "./spawn-fixture.ts";

const MODEL = "faux/faux-1";
const ALT = "faux/faux-2";

test("a coordinator switch without a name switches the coordinator's own model", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const switched = await harness.orchestrator.model("coordinator", { model: ALT });
  assert.deepEqual(switched, {
    name: "coordinator",
    model: ALT,
    state: "working",
    switched: "coordinator",
  });
  assert.deepEqual(harness.coordinatorSwitches, [ALT]);
  assert.equal(harness.roster.get("coordinator")?.model, ALT);
  // No host event carried the switch here, so the orchestrator's own write is the one that lands.
  assert.deepEqual(harness.rosterUpdates, ["coordinator"]);
  assert.equal((await harness.orchestrator.models("coordinator")).current, ALT);

  // A host that refuses the switch keeps the roster on the model it still runs.
  const refusing = await createSpawnHarness({ setCoordinatorModel: () => false });
  t.after(refusing.cleanup);
  await assert.rejects(refusing.orchestrator.model("coordinator", { model: ALT }), /credentials/);
  assert.equal(refusing.roster.get("coordinator")?.model, MODEL);
});

test("a coordinator switch whose host already recorded the row writes it once", async (t) => {
  // A real host fires `model_select` inside `setModel`, whose handler is the writer for that path;
  // the orchestrator must not write the same row a second time after it.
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

  const switched = await created.orchestrator.model("coordinator", { model: ALT });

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
    result.text.includes('"switched":"self"'),
  );
  assert.ok(confirmation !== undefined, "the tool result confirms the self switch");
  assert.match(confirmation.text, new RegExp(ALT));
  assert.match(confirmation.text, /"state":"working"/);

  assert.equal(harness.roster.get("w1")?.model, ALT);
  // Omitted name resolved to the caller: the coordinator was never touched or prompted.
  assert.equal(harness.roster.get("coordinator")?.model, MODEL);
  assert.deepEqual(harness.coordinatorSwitches, []);
  assert.equal((harness.prompts.get("w1") ?? []).length, 1);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
});

test("switching a waiting worker switches its session and wakes it to resume", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  harness.respond([fauxAssistantMessage("resumed on the new model")]);
  const switched = await harness.orchestrator.model("coordinator", { name: "w1", model: ALT });
  assert.deepEqual(switched, { name: "w1", model: ALT, state: "working", switched: "waiting" });
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === null);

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
  // The wake notice resumed the unfinished turn instead of losing the history behind it.
  assert.ok(dispatched[1].text.includes("Continue"));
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

  // A peer, a busy worker, an unknown model, and a missing model name are all refused.
  await assert.rejects(
    harness.orchestrator.model("w2", { name: "w1", model: ALT }),
    /may not switch the model/,
  );
  await assert.rejects(
    harness.orchestrator.model("coordinator", { name: "w1", model: ALT }),
    /only a waiting member/,
  );
  await assert.rejects(
    harness.orchestrator.model("coordinator", { name: "w2", model: "nope/missing" }),
    /nope\/missing/,
  );
  await assert.rejects(harness.orchestrator.model("coordinator", {}), /needs a model/);

  release();
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  assert.equal((await row(harness, "w1")).model, MODEL);
  assert.equal((await row(harness, "w2")).model, MODEL);
  assert.deepEqual(harness.coordinatorSwitches, []);
  assert.equal((harness.prompts.get("w1") ?? []).length, 1);
});
