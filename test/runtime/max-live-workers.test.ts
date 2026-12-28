import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BoardStore } from "../../src/board/board-store.ts";
import { createSwarmActions, type ModelRef } from "../../src/extension/session.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import type { SwarmActionHandler } from "../../src/runtime/tools.ts";
import {
  liveWorkerCount,
  type SpawnedWorker,
  type SpawnWorkerInput,
  type WorkerRuntime,
} from "../../src/runtime/worker-runtime.ts";
import { createSwarmFixture } from "./fixture.ts";
import { createSpawnHarness, holdSessions, waitFor } from "./spawn-fixture.ts";

const MODEL = "test/faux";
const models = (): readonly ModelRef[] => [{ provider: "test", id: "faux" }];

interface CapSwarm {
  actions: SwarmActionHandler;
  roster: RosterStore;
  spawns: SpawnWorkerInput[];
  cleanup: () => Promise<void>;
}

async function openCapSwarm(maxLiveWorkers?: number): Promise<CapSwarm> {
  const fixture = await createSwarmFixture();
  const roster = await RosterStore.open({
    swarmDir: fixture.swarmDir,
    coordinatorModel: MODEL,
  });
  const board = await BoardStore.open({
    swarmDir: fixture.swarmDir,
    members: () =>
      roster.members().map((member) => ({
        name: member.name,
        state: member.state,
        model: member.model,
        workspace: {
          mode: member.workspaceRecord?.mode ?? ("inherit" as const),
          path: member.workspaceRecord?.path ?? fixture.base,
        },
        spawner: member.spawner,
        depth: member.depth,
      })),
  });
  const spawns: SpawnWorkerInput[] = [];
  const runtime = {
    async spawn(input: SpawnWorkerInput): Promise<SpawnedWorker> {
      spawns.push(input);
      await roster.add({ name: input.name, spawner: input.caller, model: input.model });
      roster.setLiveState(input.name, "working");
      return {
        name: input.name,
        state: "working",
        model: input.model,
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
  const actions = createSwarmActions({
    roster,
    board,
    runtime,
    availableModels: models,
    allModels: models,
    scopedModels: () => [],
    setCoordinatorModel: async () => true,
    ...(maxLiveWorkers === undefined ? {} : { maxLiveWorkers }),
  });
  return {
    actions,
    roster,
    spawns,
    cleanup: async () => {
      await board.close();
      await fixture.cleanup();
    },
  };
}

const addWorker = async (swarm: CapSwarm, caller: string, name: string): Promise<void> => {
  await swarm.actions.add(caller, { name, brief: "b", model: MODEL });
};

const refusal =
  (pattern: RegExp) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof Error, `expected an Error, got ${String(error)}`);
    assert.match(error.message, pattern);
    return true;
  };

const workerStates = (swarm: CapSwarm): string[] =>
  swarm.roster
    .members()
    .filter((member) => member.name !== "coordinator")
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
    () => swarm.actions.add("coordinator", { name: "b", n: 2, brief: "b", model: MODEL }),
    refusal(/cannot add 2 workers: 7 live \(maxLiveWorkers 8\)/),
  );

  assert.equal(swarm.roster.members().length, 8);
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.name),
    Array.from({ length: 7 }, (_, index) => `w${index + 1}`),
  );

  await swarm.actions.add("coordinator", { name: "b", n: 1, brief: "b", model: MODEL });
  assert.equal(swarm.roster.members().length, 9);
  assert.equal(swarm.spawns.length, 8);
  assert.equal(swarm.spawns.at(-1)?.name, "b");
});

test("a tasks batch over the cap is refused whole and a fitting one is spawned whole", async (t) => {
  const swarm = await openCapSwarm(2);
  t.after(swarm.cleanup);

  await assert.rejects(
    () =>
      swarm.actions.add("coordinator", {
        name: "t",
        brief: "do",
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

  const added = await swarm.actions.add("coordinator", {
    name: "t",
    brief: "do",
    tasks: ["a", "b"],
    model: MODEL,
  });
  assert.deepEqual(
    added.members.map((member) => member.name),
    ["t-1", "t-2"],
  );
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.brief),
    ["do\n\nTarget: a", "do\n\nTarget: b"],
  );
  assert.deepEqual(workerStates(swarm), ["working", "working"]);
});

test("maxLiveWorkers moves the refusal point", async (t) => {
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
  await swarm.roster.update("w1", { status: "killed" });
  await addWorker(swarm, "coordinator", "w3");
  await swarm.roster.update("w2", { status: "stopped" });
  await addWorker(swarm, "coordinator", "w4");

  assert.deepEqual(
    swarm.roster.members().map((member) => [member.name, member.state]),
    [
      ["coordinator", "waiting"],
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

  assert.equal(swarm.roster.get("coordinator")?.state, "waiting");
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
  swarm.roster.setLiveState("w1", "waiting");
  swarm.roster.setLiveState("w2", "spawning");
  await assert.rejects(
    () => addWorker(swarm, "w1", "h1"),
    refusal(/cannot add 1 worker: 2 live \(maxLiveWorkers 2\)/),
  );
  assert.deepEqual(
    swarm.spawns.map((spawn) => spawn.name),
    ["w1", "w2"],
  );

  await swarm.roster.update("w2", { status: "stopped" });
  const added = await swarm.actions.add("w1", { name: "h1", brief: "b", model: MODEL });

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
  const adding = harness.actions.add("coordinator", {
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
      harness.actions.add("coordinator", {
        name: "a-5",
        brief: "work",
        model: "faux/faux-1",
        workspace: "inherit",
      }),
    refusal(/cannot add 1 worker: 4 live \(maxLiveWorkers 4\)/),
  );
});

test("auto-hibernates idle [done] workers to stopped when maxLiveWorkers is reached and revives them with history", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 2 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] round 1 from w1" })]),
    fauxAssistantMessage("w1 finished round 1"),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] round 1 from w2" })]),
    fauxAssistantMessage("w2 finished round 1"),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] work from w3" })]),
    fauxAssistantMessage("w3 finished"),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] round 2 from w1" })]),
    fauxAssistantMessage("w1 finished round 2"),
  ]);

  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "review round 1",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "waiting",
    "w1 waiting",
  );
  const w1FirstSession = harness.sessions.get("w1");
  assert.ok(w1FirstSession !== undefined);

  await harness.actions.add("coordinator", {
    name: "w2",
    brief: "execute task 2",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w2")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w2")?.state,
    (state) => state === "waiting",
    "w2 waiting",
  );

  // Spawning w3 at cap=2 auto-hibernates the oldest idle [done] worker (w1) to stopped.
  await harness.actions.add("coordinator", {
    name: "w3",
    brief: "execute task 3",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w3")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w3")?.state,
    (state) => state === "waiting",
    "w3 waiting",
  );

  assert.equal(harness.roster.get("w1")?.state, "stopped");
  assert.equal(harness.roster.get("w2")?.state, "waiting");
  assert.equal(harness.roster.get("w3")?.state, "waiting");
  assert.equal(liveWorkerCount(harness.roster.members()), 2);

  // Mentioning the hibernated w1 for round 2 revives it with its session history,
  // auto-hibernating w2 to keep live count within maxLiveWorkers=2.
  await harness.runtime.post("coordinator", "@w1 review round 2");
  const w1Revived = await waitFor(
    () => harness.sessions.get("w1"),
    (session) => session !== undefined && session !== w1FirstSession,
    "w1 revived session",
  );
  assert.ok(w1Revived !== undefined);
  await w1Revived.waitForIdle();
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "waiting",
    "w1 waiting after round 2",
  );

  assert.equal(harness.roster.get("w1")?.state, "waiting");
  assert.equal(harness.roster.get("w2")?.state, "stopped");
  assert.equal(harness.roster.get("w3")?.state, "waiting");
  assert.equal(liveWorkerCount(harness.roster.members()), 2);

  const assistantTexts = w1Revived.messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) =>
      message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text),
    );
  assert.deepEqual(assistantTexts, ["w1 finished round 1", "w1 finished round 2"]);
});

test("auto-hibernating a worker parked with swarm_wait({ from }) preserves its from-scoped park", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 2 });
  t.after(harness.cleanup);

  harness.respond([
    // w2 never posts [done], so only w1 is ever eligible for auto-hibernation.
    fauxAssistantMessage("w2 working"),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] round 1 from w1" })]),
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 4, from: ["w2"] })]),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] work from w3" })]),
    fauxAssistantMessage("w3 finished"),
    fauxAssistantMessage("w1 revived"),
  ]);

  await harness.actions.add("coordinator", {
    name: "w2",
    brief: "execute task 2",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w2")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w2")?.state,
    (state) => state === "waiting",
    "w2 waiting",
  );

  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "review round 1",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await waitFor(
    () => harness.board.parkState("w1"),
    (park) => park !== undefined,
    "w1 parked from w2",
  );
  const w1FirstSession = harness.sessions.get("w1");
  assert.ok(w1FirstSession !== undefined);

  // Spawning w3 at cap=2 auto-hibernates w1, the only idle [done] worker.
  await harness.actions.add("coordinator", {
    name: "w3",
    brief: "execute task 3",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w3")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w3")?.state,
    (state) => state === "waiting",
    "w3 waiting",
  );
  assert.equal(harness.roster.get("w1")?.state, "stopped");
  assert.equal(harness.board.isParked("w1"), true);

  // A plain post from the coordinator is outside the from-scope: it must not revive w1. (A
  // park widened to a global anything-mode subscription by hibernation would revive it here.)
  await harness.runtime.post("coordinator", "plain news from coordinator, no mention");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(harness.roster.get("w1")?.state, "stopped");
  assert.equal(harness.sessions.get("w1"), w1FirstSession);

  // A plain post from w2 is inside the scope: it revives w1 with its history, auto-hibernating
  // w3 (now the only idle [done] worker) to stay within the cap.
  await harness.runtime.post("w2", "plain news from w2, no mention");
  const w1Revived = await waitFor(
    () => harness.sessions.get("w1"),
    (session) => session !== undefined && session !== w1FirstSession,
    "w1 revived by the w2 post",
  );
  assert.ok(w1Revived !== undefined);
  await w1Revived.waitForIdle();
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "waiting",
    "w1 waiting after revival",
  );
  assert.equal(harness.roster.get("w3")?.state, "stopped");
  const revivalPrompt = harness.prompts.get("w1")?.at(-1)?.text ?? "";
  assert.ok(revivalPrompt.includes("plain news from w2"), revivalPrompt);
});

test("waiting workers without [done] and monitors are not auto-hibernated", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 2 });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("watching"), fauxAssistantMessage("still thinking")]);
  await harness.actions.add("coordinator", {
    name: "monitor",
    brief: "watch",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("monitor")?.waitForIdle();
  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "work",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w1")?.waitForIdle();

  await assert.rejects(
    () =>
      harness.actions.add("coordinator", {
        name: "w2",
        brief: "work",
        model: "faux/faux-1",
        workspace: "inherit",
      }),
    refusal(/cannot add 1 worker: 2 live \(maxLiveWorkers 2\)/),
  );
  assert.equal(harness.roster.get("monitor")?.state, "waiting");
  assert.equal(harness.roster.get("w1")?.state, "waiting");
});

test("reclaimSlots skips an ineligible oldest candidate (missing sessionFile) and hibernates the next one", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 2 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] w1 done" })]),
    fauxAssistantMessage("w1 ok"),
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] w2 done" })]),
    fauxAssistantMessage("w2 ok"),
    fauxAssistantMessage("w3 ok"),
  ]);

  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "task 1",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "waiting",
    "w1 waiting",
  );
  const w1SessionFile = harness.roster.get("w1")?.sessionFile;
  assert.ok(w1SessionFile !== null && w1SessionFile !== undefined);
  await rm(w1SessionFile);

  await harness.actions.add("coordinator", {
    name: "w2",
    brief: "task 2",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w2")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w2")?.state,
    (state) => state === "waiting",
    "w2 waiting",
  );

  await harness.actions.add("coordinator", {
    name: "w3",
    brief: "task 3",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w3")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w3")?.state,
    (state) => state === "waiting",
    "w3 waiting",
  );

  assert.equal(harness.roster.get("w1")?.state, "waiting");
  assert.equal(harness.roster.get("w2")?.state, "stopped");
  assert.equal(harness.roster.get("w3")?.state, "waiting");
});

test("a failed roster write during hibernation keeps the live session intact", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 1 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] w1 done" })]),
    fauxAssistantMessage("w1 ok"),
    fauxAssistantMessage("w1 round 2"),
  ]);

  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "task 1",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "waiting",
    "w1 waiting",
  );

  const originalUpdate = harness.roster.update.bind(harness.roster);
  let failNextStop = true;
  harness.roster.update = async (name, patch) => {
    if (failNextStop && name === "w1" && patch.status === "stopped") {
      failNextStop = false;
      throw new Error("simulated EIO");
    }
    return originalUpdate(name, patch);
  };

  assert.equal(await harness.runtime.reclaimSlots(1), 0);
  assert.equal(harness.roster.get("w1")?.status, "active");
  assert.equal(harness.roster.get("w1")?.state, "waiting");
  assert.equal(harness.runtime.isLive("w1"), true);

  // w1 still wakes cleanly on a subsequent mention.
  await harness.runtime.post("coordinator", "@w1 follow up");
  await waitFor(
    () =>
      harness.sessions
        .get("w1")
        ?.messages.some(
          (m) =>
            m.role === "assistant" &&
            m.content.some((b) => b.type === "text" && b.text === "w1 round 2"),
        ),
    (done) => done === true,
    "w1 handled round 2",
  );
});

test("switchModel racing with hibernation cleanly switches the stopped worker without throwing", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 1 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] w1 done" })]),
    fauxAssistantMessage("w1 ok"),
  ]);

  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "task 1",
    model: "faux/faux-1",
    workspace: "inherit",
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "waiting",
    "w1 waiting",
  );

  const [reclaimed, switched] = await Promise.all([
    harness.runtime.reclaimSlots(1),
    harness.runtime.switchModel("coordinator", "w1", "faux/faux-2"),
  ]);
  assert.equal(switched.model, "faux/faux-2");
  if (reclaimed === 1) {
    assert.equal(switched.state, "stopped");
    assert.equal(switched.switched, "stopped");
  } else {
    assert.equal(harness.roster.get("w1")?.status, "active");
  }
});
