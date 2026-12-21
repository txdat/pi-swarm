import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { readRoster } from "./fixture.ts";
import {
  addWorker,
  awaitRow,
  awaitSilentNotice,
  createSpawnHarness,
  idle,
  type RosterCommit,
  row,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

const COUNTER_KEYS = ["readSeq", "lastPostSeq"];

const committedRow = (document: RosterCommit["roster"], name: string): Record<string, unknown> => {
  const found = document.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no roster row for "${name}"`);
  return found;
};

const storedRow = async (harness: SpawnHarness, name: string) => {
  const document = await readRoster(path.join(harness.swarmDir, "roster.json"));
  const found = document.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no roster row for "${name}"`);
  return found;
};

const boardRow = (harness: SpawnHarness, name: string) => {
  const found = harness.board.memberTable().members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no board row for "${name}"`);
  return found;
};

const assertNoCounters = (commits: readonly RosterCommit[]): void => {
  for (const commit of commits) {
    for (const member of commit.roster.members) {
      for (const key of COUNTER_KEYS) {
        assert.equal(key in member, false);
      }
    }
  }
};

test("spawn writes only spawning and session/workspace metadata; settle writes 0 times", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  harness.clearCommits();

  const spawned = await addWorker(harness, { name: "w1", brief: "work" });
  const atSpawn = [...harness.commits];
  assert.equal(atSpawn.length, 2, JSON.stringify(atSpawn, null, 2));

  const [spawning, completed] = atSpawn;
  assert.deepEqual(committedRow(spawning.roster, "w1"), {
    name: "w1",
    status: "active",
    model: harness.models[0],
    spawner: "coordinator",
    depth: 1,
    sessionFile: null,
    workspaceRecord: {
      mode: "inherit",
      path: harness.repo,
      managed: false,
      cleanupPending: false,
      repoRoot: null,
    },
    parkedOn: null,
    parkedMode: null,
    spawnSeq: 0,
  });
  assert.deepEqual(spawning.board, []);

  const started = committedRow(completed.roster, "w1");
  assert.equal(started.status, "active");
  assert.notEqual(started.workspaceRecord, null);
  assert.equal(started.sessionFile, spawned.members[0].sessionFile);
  assert.equal(completed.board.length, 1);

  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  // Zero roster.json writes on turn settle!
  assert.equal(harness.commits.length, 2, JSON.stringify(harness.commits, null, 2));
  assertNoCounters(harness.commits);
});

test("0 roster.json writes occur across working <-> waiting, park, and wake cycles", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  harness.clearCommits();

  // Explicit wait, post wake, working turn, and auto-park on settle all write 0 times to roster.json.
  const park = harness.actions.wait("w1", 1, true);
  assert.deepEqual(park, { status: "parked", since: 1, mentionsOnly: true });

  harness.respond([fauxAssistantMessage("took it")]);
  await harness.runtime.post("coordinator", "@w1 wake up");
  await waitFor(
    () => (harness.prompts.get("w1") ?? []).length,
    (count) => count >= 1,
    "w1 prompted",
  );
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 3);

  assert.deepEqual(harness.commits, []);
  const stored = await storedRow(harness, "w1");
  assert.equal(stored.status, "active");
  assert.equal(stored.parkedOn, null);

  const board = boardRow(harness, "w1");
  const status = await row(harness, "w1");
  for (const reported of [board, status]) {
    assert.equal(reported.parkedOn, 3);
    assert.equal(reported.parkedMode, "mentions");
  }
});
