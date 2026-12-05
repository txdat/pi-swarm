import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  type RosterCommit,
  readBoardFile,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

const COUNTER_KEYS = ["readSeq", "lastPostSeq"];

const rosterRow = (document: RosterCommit["roster"], name: string): Record<string, unknown> => {
  const found = document.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no roster row for "${name}"`);
  return found;
};

/** The roster document as the file holds it now, so a commit can be compared with the state before it. */
const rosterDocument = async (harness: SpawnHarness): Promise<RosterCommit["roster"]> => {
  const text = await readFile(path.join(harness.swarmDir, "roster.json"), "utf8");
  return JSON.parse(text) as RosterCommit["roster"];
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
  assert.deepEqual(rosterRow(spawning.roster, "w1"), {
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

  const started = rosterRow(working.roster, "w1");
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
  assert.deepEqual(rosterRow(harness.commits[2].roster, "w1"), { ...started, state: "waiting" });
  assertNoCounters(harness.commits);
});

test("a post and a read record no roster commit, and a hand-over records the park clear and the working transition", async (t) => {
  const harness = await createSpawnHarness({ recordCommits: true });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const head = (await readBoardFile(harness.swarmDir)).at(-1)?.seq ?? 0;
  assert.equal((await harness.runtime.wait("w1", head)).status, "parked");
  const parked = await rosterDocument(harness);
  assert.equal(rosterRow(parked, "w1").parkedOn, head);
  harness.clearCommits();

  await harness.runtime.post("coordinator", "a note");
  harness.runtime.read("w1", { since: 0 });
  harness.respond([fauxAssistantMessage("took it")]);
  const note = (await readBoardFile(harness.swarmDir)).find((post) => post.text === "a note");
  assert.ok(note !== undefined, "the board holds no note");
  await harness.runtime.wake("w1", [note]);

  // `working` lasts only for the hand-over's own turn, so the sync point is the recorder: the two
  // commits the hand-over costs, which the roster store applies one at a time, with no counter
  // commit from the post or the read ahead of them.
  await waitFor(
    () => harness.commits.length,
    (count) => count >= 2,
    "the hand-over's two roster commits",
  );
  const [cleared, raised] = harness.commits;
  assert.deepEqual(rosterRow(cleared.roster, "w1"), { ...rosterRow(parked, "w1"), parkedOn: null });
  assert.deepEqual(rosterRow(raised.roster, "w1"), {
    ...rosterRow(cleared.roster, "w1"),
    state: "working",
  });

  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  // The third write is the turn's own settle, so neither the hand-over nor the spawn owns it.
  assert.equal(harness.commits.length, 3, JSON.stringify(harness.commits, null, 2));
  assert.deepEqual(rosterRow(harness.commits[2].roster, "w1"), {
    ...rosterRow(raised.roster, "w1"),
    state: "waiting",
  });
  assertNoCounters(harness.commits);
});
