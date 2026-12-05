import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AuthorizationRequest } from "../../src/runtime/authorization.ts";
import { authorize, DEFAULT_MAX_DEPTH } from "../../src/runtime/authorization.ts";
import { SwarmError } from "../../src/runtime/errors.ts";
import type { ModelRef } from "../../src/runtime/orchestrator.ts";
import { SwarmOrchestrator } from "../../src/runtime/orchestrator.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import type {
  SpawnedWorker,
  SpawnWorkerInput,
  WorkerRuntime,
} from "../../src/runtime/worker-runtime.ts";
import {
  coordinator,
  createSwarmFixture,
  member,
  readRoster,
  type SwarmFixture,
} from "./fixture.ts";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  row,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

const MODEL = "test/faux";
const models = (): readonly ModelRef[] => [{ provider: "test", id: "faux" }];

/** The seqs of a board read's posts branch, so a visibility assertion reads as a seq list. */
const seqsOf = (result: ReturnType<SpawnHarness["board"]["readBoard"]>): number[] =>
  result.kind === "posts" ? result.posts.map((post) => post.seq) : [];

/** One member's row from the board's own status table. */
const boardRow = (harness: SpawnHarness, name: string) => {
  const status = harness.board.readBoard({ member: "coordinator", status: true });
  if (status.kind !== "roster") throw new Error("the board reported no roster table");
  const found = status.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no board row for "${name}"`);
  return found;
};

/** One role per name, read from the store's memory and from the file it wrote. */
const rolesOf = (
  rows: readonly { name: string; role: string }[],
  names: readonly string[],
): Record<string, string> =>
  Object.fromEntries(
    names.map((name) => {
      const found = rows.find((entry) => entry.name === name);
      assert.ok(found !== undefined, `no row for "${name}"`);
      return [name, found.role];
    }),
  );

test("a row's role follows its name, and a stored role is preserved", async () => {
  const fixture: SwarmFixture = await createSwarmFixture();
  try {
    // A roster an earlier version wrote: a monitor persisted under a name the new rule does not
    // produce must keep the role it holds, in memory and in the file.
    await mkdir(fixture.swarmDir, { recursive: true });
    await writeFile(
      fixture.rosterFile,
      `${JSON.stringify(
        {
          title: null,
          members: [
            coordinator({ model: "faux/faux-1" }),
            member("legacy-mon", { role: "monitor", state: "waiting" }),
          ],
        },
        null,
        2,
      )}\n`,
    );

    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    const added = ["monitor", "monitor-2", "monitor-helper", "monitor-", "w1"];
    for (const name of added) await store.add({ name, spawner: "coordinator" });

    const names = [...added, "legacy-mon"];
    const inMemory = rolesOf(store.members(), names);
    const persisted = await readRoster(fixture.rosterFile);
    const inFile = rolesOf(persisted.members, names);

    // A monitor is the member named `monitor` or `monitor-<N>`; every other name is a worker, and
    // the store is the one place a new row's role comes from.
    for (const roles of [inMemory, inFile]) {
      assert.equal(roles.monitor, "monitor");
      assert.equal(roles["monitor-2"], "monitor");
      assert.equal(roles["monitor-helper"], "worker");
      assert.equal(roles["monitor-"], "worker");
      assert.equal(roles.w1, "worker");
      // The loader returns the role the file holds, so an upgrade is not a rewrite.
      assert.equal(roles["legacy-mon"], "monitor");
    }
    assert.equal(persisted.members.length, 7);
  } finally {
    await fixture.cleanup();
  }
});

/** An orchestrator over one real roster and a recording runtime, so a refusal's costs are visible. */
interface RecordingSwarm {
  orchestrator: SwarmOrchestrator;
  roster: RosterStore;
  spawns: SpawnWorkerInput[];
}

const openRecordingSwarm = async (fixture: SwarmFixture): Promise<RecordingSwarm> => {
  const roster = await RosterStore.open({ swarmDir: fixture.swarmDir, coordinatorModel: MODEL });
  const spawns: SpawnWorkerInput[] = [];
  const runtime = {
    async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
      spawns.push(input);
      await roster.add({
        name: input.name,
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
  });
  return { orchestrator, roster, spawns };
};

test("the authorization matrix takes the name, and a refused monitor add creates nothing", async () => {
  const fixture = await createSwarmFixture();
  try {
    const swarm = await openRecordingSwarm(fixture);
    await swarm.roster.add({ name: "w1", spawner: "coordinator" });
    await swarm.roster.update("w1", { state: "waiting" });
    const { roster, orchestrator, spawns } = swarm;

    // The matrix takes the name each produced member would carry, so a caller cannot claim a role.
    const coordinatorRow = coordinator();
    const workerRow = member("w1");
    const request = (caller: AuthorizationRequest["caller"], spawnName: string) =>
      authorize({
        action: "add",
        caller,
        spawnName,
        maxDepth: DEFAULT_MAX_DEPTH,
      });

    const monitorReason = request(workerRow, "monitor");
    assert.equal(monitorReason.allowed, false);
    if (!monitorReason.allowed) {
      assert.match(monitorReason.reason, /w1/);
      assert.match(monitorReason.reason, /monitor/);
    }
    const numberedReason = request(workerRow, "monitor-2");
    assert.equal(numberedReason.allowed, false);
    if (!numberedReason.allowed) {
      assert.match(numberedReason.reason, /w1/);
      assert.match(numberedReason.reason, /monitor/);
    }
    assert.deepEqual(request(workerRow, "monitor-helper"), { allowed: true });
    assert.deepEqual(request(workerRow, "w9"), { allowed: true });
    assert.deepEqual(request(coordinatorRow, "monitor"), { allowed: true });

    // A refused monitor add stops before any roster row, session, workspace, or brief exists.
    const before = await readFile(fixture.rosterFile);
    await assert.rejects(
      () => orchestrator.add("w1", { name: "monitor", n: 2 }),
      (error: unknown) => {
        assert.ok(error instanceof SwarmError, `expected a SwarmError, got ${String(error)}`);
        assert.match(error.message, /monitor/);
        assert.match(error.message, /only the coordinator/);
        return true;
      },
    );
    assert.deepEqual(await readFile(fixture.rosterFile), before);
    assert.equal(spawns.length, 0);

    // The rule is applied to every produced name, not to the base: `monitor-1` with `n: 2`
    // produces `monitor-1-1` and `monitor-1-2`, which are workers a worker may spawn.
    const added = await orchestrator.add("w1", { name: "monitor-1", n: 2, model: MODEL });
    assert.deepEqual(
      added.members.map((entry) => entry.name),
      ["monitor-1-1", "monitor-1-2"],
    );
    assert.deepEqual(
      spawns.map((entry) => entry.name),
      ["monitor-1-1", "monitor-1-2"],
    );
    assert.equal(roster.get("monitor-1-1")?.role, "worker");
    assert.equal(roster.get("monitor-1-2")?.role, "worker");
  } finally {
    await fixture.cleanup();
  }
});

test("a monitor-named member keeps each monitor behavior, a worker-named member each worker behavior", async (t) => {
  const harness = await createSpawnHarness({ idleTimeoutMs: 500 });
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage("watching"),
    fauxAssistantMessage("helping"),
    fauxAssistantMessage("ticked"),
  ]);
  await addWorker(harness, { name: "monitor-2", brief: "watch" });
  await idle(harness, "monitor-2");
  await awaitRow(harness, "monitor-2", (member) => member.state === "waiting");
  await addWorker(harness, { name: "monitor-helper", brief: "help" });
  await idle(harness, "monitor-helper");
  await awaitRow(harness, "monitor-helper", (member) => member.state === "waiting");
  // A channel neither member subscribed to, so reading it is the monitor's own visibility rule.
  await harness.runtime.post("coordinator", "ops note", "ops");

  assert.deepEqual(
    seqsOf(harness.board.readBoard({ member: "monitor-2", seqs: [1, 2, 3] })),
    [1, 2, 3],
  );
  assert.deepEqual(
    seqsOf(harness.board.readBoard({ member: "monitor-helper", seqs: [1, 2, 3] })),
    [1, 2],
  );

  const monitor = await row(harness, "monitor-2");
  const helper = await row(harness, "monitor-helper");
  assert.equal(monitor.role, "monitor");
  assert.equal(helper.role, "worker");
  assert.equal(boardRow(harness, "monitor-2").role, "monitor");
  assert.equal(boardRow(harness, "monitor-helper").role, "worker");

  // The worker's role block is the row's role, so a monitor's prompt states what it is.
  const prompt = harness.sessions.get("monitor-2")?.systemPrompt ?? "";
  assert.match(prompt, /a monitor in a pi-swarm/);

  // The worker is still idle and live here, so a refused tick is the role's refusal, not a
  // suspension's.
  assert.equal(helper.state, "waiting");
  assert.equal(await harness.runtime.tickMonitor("monitor-2", "[tick] watchdog probe"), true);
  assert.equal(await harness.runtime.tickMonitor("monitor-helper", "[tick] watchdog probe"), false);

  await idle(harness, "monitor-2");
  await awaitRow(harness, "monitor-2", (member) => member.state === "waiting");
  assert.deepEqual(
    (harness.prompts.get("monitor-2") ?? []).map((entry) => entry.text),
    ["watch", "[tick] watchdog probe"],
  );
  assert.deepEqual(
    (harness.prompts.get("monitor-helper") ?? []).map((entry) => entry.text),
    ["help"],
  );

  // The worker is suspended at the idle timeout; the monitor never is.
  await waitFor(
    () => row(harness, "monitor-helper"),
    (member) => member.state === "stopped",
    `"monitor-helper" suspended`,
  );
  assert.equal((await row(harness, "monitor-2")).state, "waiting");
});
