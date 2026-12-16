import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { addWorker, createSpawnHarness, type SpawnHarness, waitFor } from "./spawn-fixture.ts";

const settled = (harness: SpawnHarness, name: string) =>
  waitFor(
    () => harness.roster.get(name)?.state,
    (state) => state === "waiting",
    `"${name}" waiting`,
  );

const replies = (harness: SpawnHarness, count = 30) =>
  harness.respond(Array.from({ length: count }, () => fauxAssistantMessage("ok")));

/** Holds `roster.add` for `name` until the returned release is called. */
const holdRosterAdd = (harness: SpawnHarness, name: string): (() => void) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const add = harness.roster.add.bind(harness.roster);
  harness.roster.add = async (input) => {
    if (input.name === name) await gate;
    return add(input);
  };
  return release;
};

test("a caller killed while its add is in flight spawns nothing (F31)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await settled(harness, "w1");
  const release = holdRosterAdd(harness, "h1");

  const added = harness.actions.add("w1", { name: "h1", brief: "help", model: harness.models[0] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const killed = await harness.actions.kill("coordinator", "w1");
  release();

  await assert.rejects(added, /spawner "w1" is killed/);
  assert.equal(killed.killed[0]?.orphans, undefined);
  assert.equal(harness.roster.get("h1"), undefined);
});

test("a helper an add lands while its caller is being killed is reported as an orphan (F31)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await settled(harness, "w1");

  const added = harness.actions
    .add("w1", { name: "h1", brief: "help", model: harness.models[0] })
    .catch(() => undefined);
  const killed = await harness.actions.kill("coordinator", "w1");
  await added;

  const helper = harness.roster.get("h1");
  if (helper !== undefined && helper.status !== "killed") {
    assert.deepEqual(killed.killed[0]?.orphans, ["h1"]);
  }
});

test("a killed caller's name is not reused while its helper is still starting (F31)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await addWorker(harness, { name: "w2", brief: "b" });
  await settled(harness, "w1");
  await settled(harness, "w2");
  const release = holdRosterAdd(harness, "sub");

  const helper = harness.actions.add("w1", { name: "sub", brief: "b", model: harness.models[0] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await harness.runtime.kill("w1");
  await assert.rejects(
    harness.actions.add("w2", { name: "w1", brief: "b", model: harness.models[0] }),
    /helpers it added are still starting/,
  );
  release();

  await assert.rejects(helper, /spawner "w1" is killed/);
  assert.equal(harness.roster.get("sub"), undefined);
  assert.equal(harness.roster.get("w1")?.status, "killed");
});
