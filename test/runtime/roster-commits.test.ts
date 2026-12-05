import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { readRoster } from "./fixture.ts";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  type RosterCommit,
  readBoardFile,
  row,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

const COUNTER_KEYS = ["readSeq", "lastPostSeq"];

/** One member's row of a committed roster document, as `roster.json` held it at that commit. */
const committedRow = (document: RosterCommit["roster"], name: string): Record<string, unknown> => {
  const found = document.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no roster row for "${name}"`);
  return found;
};

/** One member's durable `roster.json` row, as the file holds it now. */
const storedRow = async (harness: SpawnHarness, name: string) => {
  const document = await readRoster(path.join(harness.swarmDir, "roster.json"));
  const found = document.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no roster row for "${name}"`);
  return found;
};

/** One member's row from the board's own status table, the table the park lives in. */
const boardRow = (harness: SpawnHarness, name: string) => {
  const status = harness.board.readBoard({ member: "coordinator", status: true });
  assert.equal(status.kind, "roster");
  if (status.kind !== "roster") throw new Error("the board reported no status table");
  const found = status.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no board row for "${name}"`);
  return found;
};

/** No committed document carries a board counter: the board owns both. */
const assertNoCounters = (commits: readonly RosterCommit[]): void => {
  for (const commit of commits) {
    for (const member of commit.roster.members) {
      for (const key of COUNTER_KEYS) {
        assert.equal(
          key in member,
          false,
          `the committed roster row for "${String(member.name)}" carries ${key}: ${JSON.stringify(member)}`,
        );
      }
    }
  }
};

test("one spawn commits the spawning row and the working row, and no commit carries a counter", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  harness.clearCommits();

  const spawned = await addWorker(harness, { name: "w1" });
  const atSpawn = [...harness.commits];
  assert.equal(atSpawn.length, 2, JSON.stringify(atSpawn, null, 2));

  const [spawning, working] = atSpawn;
  // The row before the session exists is the one a crash heals and a capacity check counts, so it
  // names no session and no workspace and the brief is not on the board yet.
  assert.deepEqual(committedRow(spawning.roster, "w1"), {
    name: "w1",
    role: "worker",
    state: "spawning",
    model: harness.models[0],
    channels: ["main"],
    spawner: "coordinator",
    depth: 1,
    sessionFile: null,
    workspaceRecord: null,
    parkedOn: null,
  });
  assert.deepEqual(spawning.board, []);

  const started = committedRow(working.roster, "w1");
  assert.equal(started.state, "working");
  assert.notEqual(started.workspaceRecord, null);
  assert.equal(started.sessionFile, spawned.members[0].sessionFile);
  assert.equal(working.board.length, 1);
  assert.equal(working.board[0].member, "coordinator");
  assert.match(working.board[0].text, /^@w1(?: |$)/);

  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  // The settle that follows the brief's turn is the only further write, and it is the settle's.
  assert.equal(harness.commits.length, 3, JSON.stringify(harness.commits, null, 2));
  assert.deepEqual(committedRow(harness.commits[2].roster, "w1"), { ...started, state: "waiting" });
  assertNoCounters(harness.commits);
});

test("a swarm_wait park records no roster commit and both tables report the park it holds", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  // The brief at `#1` is the board's only post, so a park at 1 is the head of everything there is.
  harness.clearCommits();

  const park = await harness.runtime.wait("w1", 1);
  const stored = await storedRow(harness, "w1");
  const board = boardRow(harness, "w1");
  const status = await row(harness, "w1");

  assert.deepEqual(park, { status: "parked", since: 1, mentionsOnly: true });
  // A park has one owner, the board: asking to be parked costs no durable roster write and puts no
  // park point on the row.
  assert.deepEqual(harness.commits, []);
  assert.equal(stored.state, "waiting");
  assert.equal(stored.parkedOn, null);
  // Both tables report the same park, projected from that one owner.
  for (const reported of [board, status]) {
    assert.equal(reported.parkedOn, 1);
    assert.equal(reported.parkedMode, "mentions");
  }
});

test("a hand-over records the working transition alone and both tables report the consumed park", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  assert.equal((await harness.runtime.wait("w1", 1)).status, "parked");
  harness.clearCommits();

  harness.respond([fauxAssistantMessage("took it")]);
  await harness.runtime.post("coordinator", "a note");
  const before = await storedRow(harness, "w1");
  const note = (await readBoardFile(harness.swarmDir)).find((post) => post.text === "a note");
  assert.ok(note !== undefined, "the board holds no note");

  void harness.runtime.wake("w1", [note]);

  // `working` lasts only for the hand-over's own turn, so the sync point is the recorder: the
  // documents the hand-over wrote, the `working` row and the settle that follows it.
  const states = (commits: readonly RosterCommit[]): string[] =>
    commits.map((commit) => String(committedRow(commit.roster, "w1").state));
  const commits = await waitFor(
    () => harness.commits,
    (recorded) =>
      states(recorded).includes("working") &&
      states(recorded).lastIndexOf("waiting") > states(recorded).indexOf("working"),
    "the hand-over's working and settled rows",
  );

  assert.equal(commits.length, 2, JSON.stringify(commits, null, 2));
  // The board consumed the park to hand the post over, so the transition writes no park point: the
  // row moves from `waiting` to `working` and back, and nothing else about it changes.
  assert.deepEqual(committedRow(commits[0].roster, "w1"), { ...before, state: "working" });
  assert.deepEqual(committedRow(commits[1].roster, "w1"), {
    ...committedRow(commits[0].roster, "w1"),
    state: "waiting",
  });

  const board = boardRow(harness, "w1");
  const status = await row(harness, "w1");
  for (const reported of [board, status]) {
    assert.equal(reported.parkedOn, null);
    assert.equal(reported.parkedMode, null);
  }
  assertNoCounters(harness.commits);
});
