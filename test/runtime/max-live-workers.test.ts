import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SwarmError } from "../../src/runtime/errors.ts";
import { liveWorkerCount } from "../../src/runtime/live-workers.ts";
import type { ModelRef } from "../../src/runtime/orchestrator.ts";
import { SwarmOrchestrator } from "../../src/runtime/orchestrator.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import type {
  SpawnedWorker,
  SpawnWorkerInput,
  WorkerRuntime,
} from "../../src/runtime/worker-runtime.ts";
import { createSwarmFixture } from "./fixture.ts";
import { createSpawnHarness, holdSessions, waitFor } from "./spawn-fixture.ts";

const MODEL = "test/faux";
const models = (): readonly ModelRef[] => [{ provider: "test", id: "faux" }];

interface CapSwarm {
  orchestrator: SwarmOrchestrator;
  roster: RosterStore;
  /** Every spawn the orchestrator delegated, in order; the refusal must leave it untouched. */
  spawns: SpawnWorkerInput[];
  cleanup: () => Promise<void>;
}

/**
 * An orchestrator over one real roster and a recording runtime: the cap is decided from the roster
 * before any spawn, so the recorded call list shows exactly what the refusal prevented.
 */
async function openCapSwarm(maxLiveWorkers?: number): Promise<CapSwarm> {
  const fixture = await createSwarmFixture();
  const roster = await RosterStore.open({
    swarmDir: fixture.swarmDir,
    coordinatorModel: MODEL,
  });
  const spawns: SpawnWorkerInput[] = [];
  const runtime = {
    async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
      spawns.push(input);
      await roster.add({
        name: input.name,
        role: input.role,
        spawner: input.caller,
        model: input.model,
        channels: input.channels,
      });
      await roster.update(input.name, { state: "working" });
      return {
        name: input.name,
        state: "working",
        model: input.model,
        channels: [...input.channels],
        sessionFile: null,
        workspaceRecord: {
          mode: input.workspace,
          path: fixture.base,
          managed: false,
          cleanupPending: false,
          repoRoot: null,
        },
        briefSeq: spawns.length,
        briefWarnings: [],
      };
    },
  } as unknown as WorkerRuntime;
  const orchestrator = await SwarmOrchestrator.open({
    swarmDir: fixture.swarmDir,
    roster,
    workerRuntime: runtime,
    availableModels: models,
    ...(maxLiveWorkers === undefined ? {} : { maxLiveWorkers }),
  });
  return {
    orchestrator,
    roster,
    spawns,
    cleanup: fixture.cleanup,
  };
}

const addWorker = async (swarm: CapSwarm, caller: string, name: string): Promise<void> => {
  await swarm.orchestrator.add(caller, { name, brief: "b", model: MODEL });
};

const refusal =
  (pattern: RegExp) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof SwarmError, `expected a SwarmError, got ${String(error)}`);
    assert.match(error.message, pattern);
    return true;
  };

const workerStates = (swarm: CapSwarm): string[] =>
  swarm.roster
    .members()
    .filter((member) => member.role !== "coordinator")
    .map((member) => member.state);

test("the default cap spawns 8 live workers and refuses the 9th", async (t) => {
  const swarm = await openCapSwarm();
  t.after(swarm.cleanup);

  for (let index = 1; index <= 8; index += 1) {
    await addWorker(swarm, "coordinator", `w${index}`);
  }
  await assert.rejects(
    () => addWorker(swarm, "coordinator", "w9"),
    refusal(/cannot add 1 worker: 8 live \(maxLiveWorkers 8\)/),
  );

  const names = Array.from({ length: 8 }, (_, index) => `w${index + 1}`);
  assert.deepEqual(
    swarm.roster.members().map((member) => member.name),
    ["coordinator", ...names],
  );
  assert.deepEqual(
    workerStates(swarm),
    names.map(() => "working"),
  );
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.name),
    names,
  );
});

test("a batch over the cap is refused before its first spawn", async (t) => {
  const swarm = await openCapSwarm();
  t.after(swarm.cleanup);

  for (let index = 1; index <= 7; index += 1) {
    await addWorker(swarm, "coordinator", `w${index}`);
  }
  await assert.rejects(
    () =>
      swarm.orchestrator.add("coordinator", {
        name: "b",
        n: 2,
        brief: "b",
        model: MODEL,
      }),
    refusal(/cannot add 2 workers: 7 live \(maxLiveWorkers 8\)/),
  );

  assert.equal(swarm.roster.members().length, 8);
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.name),
    Array.from({ length: 7 }, (_, index) => `w${index + 1}`),
  );

  await swarm.orchestrator.add("coordinator", { name: "b", n: 1, brief: "b", model: MODEL });
  assert.equal(swarm.roster.members().length, 9);
  assert.equal(swarm.spawns.length, 8);
  assert.equal(swarm.spawns.at(-1)?.name, "b");
});

test("a tasks batch over the cap is refused whole and a fitting one is spawned whole", async (t) => {
  const swarm = await openCapSwarm(2);
  t.after(swarm.cleanup);

  await assert.rejects(
    () =>
      swarm.orchestrator.add("coordinator", {
        name: "t",
        tasks: ["a", "b", "c"],
        model: MODEL,
      }),
    refusal(/cannot add 3 workers: 0 live \(maxLiveWorkers 2\)/),
  );
  assert.deepEqual(
    swarm.roster.members().map((member) => member.name),
    ["coordinator"],
  );
  assert.equal(swarm.spawns.length, 0);

  const added = await swarm.orchestrator.add("coordinator", {
    name: "t",
    tasks: ["a", "b"],
    model: MODEL,
  });
  assert.deepEqual(
    added.members.map((member) => member.name),
    ["t-1", "t-2"],
  );
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.brief),
    ["a", "b"],
  );
  assert.deepEqual(workerStates(swarm), ["working", "working"]);
});

test("the orchestrator maxLiveWorkers option moves the refusal point", async (t) => {
  const swarm = await openCapSwarm(2);
  t.after(swarm.cleanup);

  await addWorker(swarm, "coordinator", "w1");
  await addWorker(swarm, "coordinator", "w2");
  await assert.rejects(
    () => addWorker(swarm, "coordinator", "w3"),
    refusal(/cannot add 1 worker: 2 live \(maxLiveWorkers 2\)/),
  );

  assert.deepEqual(
    swarm.roster.members().map((member) => member.name),
    ["coordinator", "w1", "w2"],
  );
});

test("killed and stopped members free their slots", async (t) => {
  const swarm = await openCapSwarm(2);
  t.after(swarm.cleanup);

  await addWorker(swarm, "coordinator", "w1");
  await addWorker(swarm, "coordinator", "w2");
  await assert.rejects(
    () => addWorker(swarm, "coordinator", "w3"),
    refusal(/cannot add 1 worker: 2 live \(maxLiveWorkers 2\)/),
  );
  await swarm.roster.update("w1", { state: "killed" });
  await addWorker(swarm, "coordinator", "w3");
  await swarm.roster.update("w2", { state: "stopped" });
  await addWorker(swarm, "coordinator", "w4");

  assert.deepEqual(
    swarm.roster.members().map((member) => [member.name, member.state]),
    [
      ["coordinator", "working"],
      ["w1", "killed"],
      ["w2", "stopped"],
      ["w3", "working"],
      ["w4", "working"],
    ],
  );
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.name),
    ["w1", "w2", "w3", "w4"],
  );
});

test("the coordinator row does not occupy a slot", async (t) => {
  const swarm = await openCapSwarm(1);
  t.after(swarm.cleanup);

  assert.equal(swarm.roster.get("coordinator")?.state, "working");
  await addWorker(swarm, "coordinator", "w1");
  await assert.rejects(
    () => addWorker(swarm, "coordinator", "w2"),
    refusal(/cannot add 1 worker: 1 live \(maxLiveWorkers 1\)/),
  );

  assert.deepEqual(
    swarm.roster.members().map((member) => member.name),
    ["coordinator", "w1"],
  );
});

test("waiting and spawning members fill the cap for a worker caller too", async (t) => {
  const swarm = await openCapSwarm(2);
  t.after(swarm.cleanup);

  await addWorker(swarm, "coordinator", "w1");
  await addWorker(swarm, "coordinator", "w2");
  await swarm.roster.update("w1", { state: "waiting" });
  await swarm.roster.update("w2", { state: "spawning" });
  await assert.rejects(
    () => addWorker(swarm, "w1", "h1"),
    refusal(/cannot add 1 worker: 2 live \(maxLiveWorkers 2\)/),
  );
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.name),
    ["w1", "w2"],
  );

  await swarm.roster.update("w2", { state: "stopped" });
  const added = await swarm.orchestrator.add("w1", { name: "h1", brief: "b", model: MODEL });

  assert.deepEqual(
    added.members.map((member) => member.name),
    ["h1"],
  );
  assert.equal(swarm.roster.get("h1")?.spawner, "w1");
  assert.equal(swarm.roster.get("h1")?.state, "working");
  assert.equal(swarm.roster.members().length, 4);
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.name),
    ["w1", "w2", "h1"],
  );
});

test("a batch that fills the cap never exceeds it while its workers spawn", async (t) => {
  const hold = holdSessions();
  // The live count at each hold: every one of these spawns is mid-spawn, so the roster is sampled
  // with the batch's rows in it and none of them finished.
  const samples: number[] = [];
  const harness = await createSpawnHarness({
    maxLiveWorkers: 4,
    beforeSession: async (name) => {
      samples.push(liveWorkerCount(harness.roster.members()));
      await hold.beforeSession(name);
    },
  });
  t.after(harness.cleanup);

  const names = ["a-1", "a-2", "a-3", "a-4"];
  harness.respond(names.map(() => fauxAssistantMessage("ok")));
  const adding = harness.orchestrator.add("coordinator", {
    name: "a",
    n: names.length,
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await waitFor(
    () => samples.length,
    (count) => count === names.length,
    "four spawns in flight",
  );
  hold.open();
  const added = await adding;
  for (const name of names) await harness.sessions.get(name)?.waitForIdle();

  assert.deepEqual(
    added.members.map((member) => member.name),
    names,
  );
  assert.deepEqual(
    [...samples].sort((left, right) => left - right),
    [1, 2, 3, 4],
  );
  assert.ok(
    samples.every((live) => live <= 4),
    `live counts ${samples.join(", ")}`,
  );

  await assert.rejects(
    () =>
      harness.orchestrator.add("coordinator", {
        name: "a-5",
        brief: "work",
        model: "faux/faux-1",
        workspace: "inherit",
      }),
    refusal(/cannot add 1 worker: 4 live \(maxLiveWorkers 4\)/),
  );
});
