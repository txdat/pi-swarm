import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createSwarmActions } from "../../src/extension/session.ts";
import type {
  SpawnedWorker,
  SpawnWorkerInput,
  WorkerRuntime,
} from "../../src/runtime/worker-runtime.ts";
import { createSpawnHarness } from "./spawn-fixture.ts";

const VENDOR_ID = "deepseek-ai/deepseek-v4.1-flash-1214";
const VENDOR_REF = `${VENDOR_ID}:high`;
const CANONICAL_REF = `deploy/${VENDOR_REF}`;

test("swarm add hands the runtime the canonical provider/id of a vendor-qualified model id", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const deploy = { provider: "deploy", id: VENDOR_ID };
  let spawned: SpawnWorkerInput | undefined;
  const runtime = {
    reservedCount: () => 0,
    async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
      spawned = input;
      return {
        name: input.name,
        state: "working",
        model: input.model,
        sessionFile: null,
        workspaceRecord: {
          mode: input.workspace,
          path: harness.base,
          managed: false,
          cleanupPending: false,
          repoRoot: null,
        },
        briefSeq: 1,
        briefWarnings: [],
      };
    },
  } as unknown as WorkerRuntime;
  const actions = createSwarmActions({
    roster: harness.roster,
    board: harness.board,
    runtime,
    availableModels: () => [deploy],
    allModels: () => [deploy],
    scopedModels: () => [],
    setCoordinatorModel: async () => true,
  });

  const added = await actions.add("coordinator", { name: "w1", brief: "b", model: VENDOR_REF });
  assert.equal(added.members.length, 1);
  assert.equal(spawned?.model, CANONICAL_REF);
});

test("swarm add spawns a worker resolving a vendor-qualified model id and thinking suffix", async (t) => {
  const harness = await createSpawnHarness({
    provider: "deploy",
    models: [{ id: VENDOR_ID, reasoning: true }],
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);

  await harness.actions.add("coordinator", { name: "w1", brief: "work", model: VENDOR_REF });
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined, "no session recorded for w1");
  await session.waitForIdle();

  assert.equal(session.model?.provider, "deploy");
  assert.equal(session.model?.id, VENDOR_ID);
  assert.equal(session.thinkingLevel, "high");
  assert.equal(harness.roster.get("w1")?.model, CANONICAL_REF);
});

test("swarm model stores the canonical provider/id when switching a stopped worker by model id", async (t) => {
  const harness = await createSpawnHarness({
    provider: "deploy",
    models: [{ id: "other-model" }, { id: VENDOR_ID, reasoning: true }],
  });
  t.after(harness.cleanup);
  await harness.roster.add({ name: "w1", spawner: "coordinator", model: "deploy/other-model" });
  await harness.roster.update("w1", { status: "stopped" });

  const switched = await harness.actions.model("coordinator", { name: "w1", model: VENDOR_REF });
  assert.equal(switched.model, CANONICAL_REF);
  assert.equal(harness.roster.get("w1")?.model, CANONICAL_REF);
});

test("an ambiguous model id is refused with candidate provider/id refs", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const models = [
    { provider: "alpha", id: "shared" },
    { provider: "beta", id: "shared" },
  ];
  const actions = createSwarmActions({
    roster: harness.roster,
    board: harness.board,
    runtime: harness.runtime,
    availableModels: () => models,
    allModels: () => models,
    scopedModels: () => [],
    setCoordinatorModel: async () => true,
  });

  await assert.rejects(
    actions.add("coordinator", { name: "w1", brief: "b", model: "shared" }),
    /ambiguous model "shared": matches alpha\/shared, beta\/shared/,
  );
  await assert.rejects(
    actions.model("coordinator", { model: "shared:high" }),
    /ambiguous model "shared:high": matches alpha\/shared, beta\/shared/,
  );
});

test("an unknown model id is refused by validation", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  await assert.rejects(
    harness.actions.add("coordinator", { name: "w1", brief: "b", model: "missing-id:high" }),
    /unknown model "missing-id:high"/,
  );
});
