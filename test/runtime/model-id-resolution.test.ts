import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createSwarmActions } from "../../src/extension/session.ts";
import {
  type SpawnedWorker,
  type SpawnWorkerInput,
  WorkerRuntime,
} from "../../src/runtime/worker-runtime.ts";
import { createSpawnHarness } from "./spawn-fixture.ts";

const VENDOR_ID = "deepseek-ai/deepseek-v4.1-flash-1214";
const VENDOR_REF = `${VENDOR_ID}:high`;

test("a vendor-qualified model id with a thinking suffix passes swarm add validation", async (t) => {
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
  assert.equal(spawned?.model, VENDOR_REF);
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
  assert.equal(harness.roster.get("w1")?.model, VENDOR_REF);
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

test("WorkerRuntime refuses an ambiguous model id with candidate provider/id refs", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const models = [
    { provider: "alpha", id: "shared" },
    { provider: "beta", id: "shared" },
  ];
  const runtime = await WorkerRuntime.open({
    swarmDir: harness.swarmDir,
    coordinatorCwd: harness.repo,
    roster: harness.roster,
    board: harness.board,
    workspace: harness.workspace,
    agentDir: harness.agentDir,
    modelRuntime: { getModels: () => models } as unknown as ModelRuntime,
  });
  t.after(() => runtime.dispose());

  await assert.rejects(
    runtime.switchModel("coordinator", "coordinator", "shared"),
    /ambiguous model "shared": matches alpha\/shared, beta\/shared/,
  );
});

test("WorkerRuntime prefers an available model over an unavailable duplicate id", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const available = [{ provider: "alpha", id: "shared" }];
  const models = [available[0], { provider: "beta", id: "shared" }];
  const sources = [
    {
      name: "w-host",
      options: {
        modelRuntime: { getModels: () => models } as unknown as ModelRuntime,
        availableModels: () => available,
      },
    },
    {
      name: "w-snapshot",
      options: {
        modelRuntime: {
          getModels: () => models,
          getAvailableSnapshot: () => available,
        } as unknown as ModelRuntime,
      },
    },
  ];
  for (const source of sources) {
    await harness.roster.add({ name: source.name, spawner: "coordinator", model: "shared" });
    await harness.roster.update(source.name, { status: "stopped" });
    const runtime = await WorkerRuntime.open({
      swarmDir: harness.swarmDir,
      coordinatorCwd: harness.repo,
      roster: harness.roster,
      board: harness.board,
      workspace: harness.workspace,
      agentDir: harness.agentDir,
      ...source.options,
    });
    try {
      assert.deepEqual(await runtime.switchModel("coordinator", source.name, "shared"), {
        model: "shared",
        state: "stopped",
        switched: "stopped",
      });
    } finally {
      await runtime.dispose();
    }
  }
});
