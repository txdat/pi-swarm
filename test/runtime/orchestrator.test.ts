import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { RosterRow } from "../../src/board/board-store.ts";
import { SwarmError } from "../../src/runtime/errors.ts";
import { expandNames, validateName } from "../../src/runtime/names.ts";
import type { ModelRef, SwarmStatus } from "../../src/runtime/orchestrator.ts";
import { SwarmOrchestrator } from "../../src/runtime/orchestrator.ts";
import type { RosterPatch } from "../../src/runtime/roster.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import type {
  SpawnedWorker,
  SpawnWorkerInput,
  WorkerRuntime,
} from "../../src/runtime/worker-runtime.ts";
import { createSwarmFixture } from "./fixture.ts";

const noModels = (): readonly ModelRef[] => [];

test("status lists every live member for any known caller", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "anthropic/claude-sonnet-4",
    });
    await store.setTitle("Swarm A");
    await store.add({ name: "w1", role: "worker", spawner: "coordinator" });
    await store.add({ name: "m1", role: "monitor", spawner: "coordinator" });
    await store.add({ name: "h1", role: "worker", spawner: "w1" });
    await store.update("w1", {
      state: "waiting",
      model: "openai/gpt-5",
      parkedOn: 3,
    });
    await store.update("h1", { state: "killed" });
    const before = await readFile(fixture.rosterFile);

    // The table the board projects for the same swarm: a member the roster's own row reports with
    // no park and no counters, and a park point and post time the roster does not hold.
    const rows: RosterRow[] = [
      {
        name: "coordinator",
        role: "coordinator",
        state: "working",
        model: "anthropic/claude-sonnet-4",
        channels: ["main"],
        spawner: null,
        depth: 0,
        parkedOn: null,
        parkedMode: null,
        readSeq: 0,
        lastPostSeq: 0,
        lastPostTs: null,
      },
      {
        name: "w1",
        role: "worker",
        state: "waiting",
        model: "openai/gpt-5",
        channels: ["main"],
        spawner: "coordinator",
        depth: 1,
        parkedOn: 5,
        parkedMode: "mentions",
        readSeq: 3,
        lastPostSeq: 5,
        lastPostTs: "2025-01-01T00:00:00.000Z",
      },
      {
        name: "m1",
        role: "monitor",
        state: "spawning",
        model: null,
        channels: ["main"],
        spawner: "coordinator",
        depth: 1,
        parkedOn: null,
        parkedMode: null,
        readSeq: 0,
        lastPostSeq: 0,
        lastPostTs: null,
      },
    ];

    const orchestrator = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: noModels,
      // The board's table is the one `status` reports, verbatim: it owns each member's park point
      // and both counters, and a row carries the same fields `read_board({ status: true })` does.
      // The park point below is not the roster's `3`, so a row assembled from the roster shows up.
      memberTable: () => ({ members: rows, killedCount: 1 }),
    });
    const expected: SwarmStatus = { title: "Swarm A", killedCount: 1, members: rows };

    for (const caller of ["coordinator", "w1", "m1"]) {
      assert.deepEqual(await orchestrator.status(caller), expected, `status(${caller})`);
    }
    await assert.rejects(
      orchestrator.status("ghost"),
      (error: unknown) => error instanceof SwarmError && error.message.includes("ghost"),
    );
    assert.deepEqual(await readFile(fixture.rosterFile), before);
  } finally {
    await fixture.cleanup();
  }
});

test("models lists available or all for the caller", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.add({
      name: "w1",
      role: "worker",
      spawner: "coordinator",
      model: "anthropic/claude-sonnet-4",
    });
    const before = await readFile(fixture.rosterFile);
    const available = (): readonly ModelRef[] => [
      { provider: "openai", id: "gpt-5" },
      { provider: "anthropic", id: "claude-sonnet-4" },
      { provider: "openai", id: "gpt-5" },
    ];
    const complete = (): readonly ModelRef[] => [
      ...available(),
      { provider: "openai", id: "gpt-5-mini" },
    ];
    const orchestrator = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: available,
      allModels: complete,
    });
    const withoutFull = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: available,
    });

    const sortedAvailable = ["anthropic/claude-sonnet-4", "openai/gpt-5"];
    assert.deepEqual(await orchestrator.models("w1"), {
      all: false,
      current: "anthropic/claude-sonnet-4",
      models: sortedAvailable,
    });
    assert.deepEqual(await orchestrator.models("w1", { all: true }), {
      all: true,
      current: "anthropic/claude-sonnet-4",
      models: [...sortedAvailable, "openai/gpt-5-mini"],
    });
    assert.deepEqual(await withoutFull.models("w1", { all: true }), {
      all: true,
      current: "anthropic/claude-sonnet-4",
      models: sortedAvailable,
    });
    await assert.rejects(
      orchestrator.models("ghost"),
      (error: unknown) => error instanceof SwarmError && error.message.includes("ghost"),
    );
    assert.deepEqual(await readFile(fixture.rosterFile), before);
  } finally {
    await fixture.cleanup();
  }
});

const mixedAvailable = (): readonly ModelRef[] => [
  { provider: "openai", id: "gpt-5" },
  { provider: "anthropic", id: "claude-sonnet-4" },
  { provider: "openai", id: "gpt-5" },
];

const mixedComplete = (): readonly ModelRef[] => [
  ...mixedAvailable(),
  { provider: "openai", id: "gpt-5-mini" },
];

const scopedTo =
  (...refs: readonly ModelRef[]) =>
  (): readonly ModelRef[] => [...refs];

const mixedRoster = async (swarmDir: string): Promise<void> => {
  const store = await RosterStore.open({ swarmDir });
  await store.add({
    name: "w1",
    role: "worker",
    spawner: "coordinator",
    model: "anthropic/claude-sonnet-4",
  });
};

test("the session's scope narrows the models list and an empty scope lists every available model", async () => {
  const fixture = await createSwarmFixture();
  try {
    await mixedRoster(fixture.swarmDir);
    const before = await readFile(fixture.rosterFile);
    const orchestrator = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: mixedAvailable,
      allModels: mixedComplete,
      scopedModels: scopedTo({ provider: "anthropic", id: "claude-sonnet-4" }),
    });
    const emptyScope = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: mixedAvailable,
      scopedModels: scopedTo(),
    });
    const withoutScope = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: mixedAvailable,
    });

    assert.deepEqual(await orchestrator.models("w1"), {
      all: false,
      current: "anthropic/claude-sonnet-4",
      models: ["anthropic/claude-sonnet-4"],
    });
    const unscopedList = {
      all: false,
      current: "anthropic/claude-sonnet-4",
      models: ["anthropic/claude-sonnet-4", "openai/gpt-5"],
    };
    assert.deepEqual(await emptyScope.models("w1"), unscopedList);
    assert.deepEqual(await withoutScope.models("w1"), unscopedList);
    assert.deepEqual(await readFile(fixture.rosterFile), before);
  } finally {
    await fixture.cleanup();
  }
});

test("all models ignores the session's scope", async () => {
  const fixture = await createSwarmFixture();
  try {
    await mixedRoster(fixture.swarmDir);
    const orchestrator = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: mixedAvailable,
      allModels: mixedComplete,
      scopedModels: scopedTo({ provider: "openai", id: "gpt-5-mini" }),
    });

    assert.deepEqual(await orchestrator.models("w1", { all: true }), {
      all: true,
      current: "anthropic/claude-sonnet-4",
      models: ["anthropic/claude-sonnet-4", "openai/gpt-5", "openai/gpt-5-mini"],
    });
    assert.deepEqual(await orchestrator.models("w1"), {
      all: false,
      current: "anthropic/claude-sonnet-4",
      models: ["openai/gpt-5-mini"],
    });
  } finally {
    await fixture.cleanup();
  }
});

test("the session's scope narrows the models list without narrowing what a spawn accepts", async () => {
  const fixture = await createSwarmFixture();
  try {
    const spawns: SpawnWorkerInput[] = [];
    const runtime = {
      async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
        spawns.push(input);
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
      availableModels: mixedAvailable,
      scopedModels: scopedTo({ provider: "anthropic", id: "claude-sonnet-4" }),
      workerRuntime: runtime,
    });

    assert.deepEqual((await orchestrator.models("coordinator")).models, [
      "anthropic/claude-sonnet-4",
    ]);
    const added = await orchestrator.add("coordinator", {
      name: "w1",
      model: "openai/gpt-5",
      workspace: "inherit",
    });
    assert.deepEqual(
      added.members.map((member) => ({ name: member.name, model: member.model })),
      [{ name: "w1", model: "openai/gpt-5" }],
    );
    assert.deepEqual(
      spawns.map((spawn) => ({ name: spawn.name, model: spawn.model })),
      [{ name: "w1", model: "openai/gpt-5" }],
    );
  } finally {
    await fixture.cleanup();
  }
});

test("only the coordinator sets a non-empty title", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.setTitle("Old");
    await store.add({ name: "w1", role: "worker", spawner: "coordinator" });
    await store.add({ name: "m1", role: "monitor", spawner: "coordinator" });
    const before = await readFile(fixture.rosterFile);
    const orchestrator = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: noModels,
    });

    for (const [caller, title] of [
      ["w1", "New"],
      ["m1", "New"],
    ] as const) {
      await assert.rejects(orchestrator.title(caller, title), SwarmError);
    }
    await assert.rejects(
      orchestrator.title("coordinator", "   "),
      (error: unknown) => error instanceof SwarmError && error.message.includes("title"),
    );
    assert.deepEqual(await readFile(fixture.rosterFile), before);
    assert.equal((await orchestrator.status("coordinator")).title, "Old");

    assert.deepEqual(await orchestrator.title("coordinator", "  Swarm A  "), { title: "Swarm A" });
    const reopened = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: noModels,
    });
    assert.equal((await reopened.status("w1")).title, "Swarm A");
  } finally {
    await fixture.cleanup();
  }
});

test("a rejected request changes no roster state", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.setTitle("Keep");
    await store.add({ name: "w1", role: "worker", spawner: "coordinator" });
    await store.update("w1", { state: "waiting", model: "openai/gpt-5" });
    const before = await readFile(fixture.rosterFile);
    const rows = store.members();
    const orchestrator = await SwarmOrchestrator.open({
      swarmDir: fixture.swarmDir,
      availableModels: noModels,
    });

    const attempts: Array<() => Promise<unknown>> = [
      () => orchestrator.title("w1", "X"),
      () => orchestrator.title("coordinator", "  "),
      () => orchestrator.status("ghost"),
      () => orchestrator.models("ghost"),
      () => store.add({ name: "coordinator", role: "worker", spawner: "coordinator" }),
      () => store.add({ name: "w2", role: "coordinator", spawner: "coordinator" }),
      () => store.update("w1", { parkedOn: -1 }),
      () => store.update("w1", { state: "bogus" as unknown as RosterPatch["state"] }),
      () => store.remove("ghost"),
      async () => expandNames("coordinator", 2),
      async () => validateName("coordinator-2"),
    ];
    for (const attempt of attempts) await assert.rejects(attempt(), SwarmError);

    assert.deepEqual(await readFile(fixture.rosterFile), before);
    assert.deepEqual(store.members(), rows);
    assert.equal(store.title, "Keep");
    assert.equal(store.get("w1")?.state, "waiting");
    assert.equal(store.get("w1")?.model, "openai/gpt-5");
  } finally {
    await fixture.cleanup();
  }
});
