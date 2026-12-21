import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { readRoster } from "./fixture.ts";
import {
  addWorker,
  awaitRow,
  awaitSilentNotice,
  createSpawnHarness,
  idle,
  row,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

const boardRow = (harness: SpawnHarness, name: string) => {
  const found = harness.board.memberTable().members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no board row for "${name}"`);
  return found;
};

const rosterFileRow = async (harness: SpawnHarness, name: string) => {
  const document = await readRoster(path.join(harness.swarmDir, "roster.json"));
  return document.members.find((member) => member.name === name);
};

const settledWorker = async (harness: SpawnHarness): Promise<void> => {
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
};

test("a live member's reported park is the board's, never the roster's copy", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  await settledWorker(harness);
  await harness.roster.update("w1", { parkedOn: 3, parkedMode: "anything" });

  // Settled worker auto-parked at 1 (mentions), ignoring roster.json's copy (3, anything).
  const withAutoPark = await row(harness, "w1");
  const boardWithAutoPark = boardRow(harness, "w1");
  assert.equal(withAutoPark.state, "waiting");
  assert.equal(withAutoPark.parkedOn, 1);
  assert.equal(withAutoPark.parkedMode, "mentions");
  assert.equal(boardWithAutoPark.parkedOn, 1);
  assert.equal(boardWithAutoPark.parkedMode, "mentions");

  const park = harness.board.wait({ member: "w1", since: 5, mentionsOnly: false });
  const updated = await row(harness, "w1");
  const boardUpdated = boardRow(harness, "w1");
  assert.deepEqual(park, {
    status: "parked",
    since: 2,
    mentionsOnly: false,
    note: "since clamped from 5 to board head 2",
  });
  for (const reported of [updated, boardUpdated]) {
    assert.equal(reported.parkedOn, 2);
    assert.equal(reported.parkedMode, "anything");
  }
});

test("only the stopped transition writes a park point and mode", async (t) => {
  const parked = await createSpawnHarness();
  t.after(parked.cleanup);
  await settledWorker(parked);
  assert.equal(parked.actions.wait("w1", 1, false).status, "parked");
  await parked.runtime.shutdown(200);
  const stoppedWithPark = await rosterFileRow(parked, "w1");
  assert.equal(stoppedWithPark?.status, "stopped");
  assert.equal(stoppedWithPark?.parkedOn, 1);
  assert.equal(stoppedWithPark?.parkedMode, "anything");

  const stale = await createSpawnHarness();
  t.after(stale.cleanup);
  await settledWorker(stale);
  stale.board.unregisterWait("w1");
  await stale.roster.update("w1", { parkedOn: 9, parkedMode: "mentions" });
  await stale.runtime.shutdown(200);
  const stoppedWithoutPark = await rosterFileRow(stale, "w1");
  assert.equal(stoppedWithoutPark?.status, "stopped");
  assert.equal(stoppedWithoutPark?.parkedOn, null);
  assert.equal(stoppedWithoutPark?.parkedMode, null);
});

test("a parked worker's wake carries every mention of one committed batch", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  await settledWorker(harness);
  harness.respond([fauxAssistantMessage("both read")]);

  await Promise.all(
    ["@w1 first", "@w1 second"].map((text) => harness.runtime.post("coordinator", text)),
  );
  await idle(harness, "w1");

  const prompts = harness.prompts.get("w1") ?? [];
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]?.text ?? "", /@w1 first\n.*@w1 second/);
});

test("a since past the cursor delivers a skipped unread mention once, never losing or duplicating it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  await settledWorker(harness);
  // The settled worker's notice (#2) is the coordinator's first unread mention; read it.
  harness.actions.wait("coordinator", undefined, true);
  const start = harness.board.counters("coordinator").readSeq;
  const long = await harness.board.postMessage({
    member: "w1",
    text: `@coordinator ${"x".repeat(2500)}`,
  });
  await harness.board.postMessage({ member: "w1", text: "unrelated" });
  const third = await harness.board.postMessage({ member: "w1", text: "@coordinator third" });

  const skipped = harness.actions.wait("coordinator", long.seq + 1, true);
  assert.equal(skipped.status, "unread");
  assert.deepEqual(skipped.status === "unread" ? skipped.posts.map((post) => post.seq) : [], [
    long.seq,
    third.seq,
  ]);
  assert.ok(harness.board.counters("coordinator").readSeq > start);
  assert.equal(harness.board.counters("coordinator").readSeq, third.seq);

  const next = harness.actions.wait("coordinator", undefined, true);
  assert.equal(next.status, "parked");
  assert.equal(next.since, third.seq);
});

test("swarm_wait with a since past the cursor over a clean gap still marks the delivery read", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  await settledWorker(harness);
  harness.actions.wait("coordinator", undefined, true);
  await harness.board.postMessage({ member: "w1", text: "unrelated" });
  const mention = await harness.board.postMessage({ member: "w1", text: "@coordinator hi" });

  const result = harness.actions.wait("coordinator", mention.seq - 1, true);
  assert.equal(result.status, "unread");
  assert.equal(harness.board.counters("coordinator").readSeq, mention.seq);
});

test("a shutdown during a turn an anything park started keeps the mode for revival (F51)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  let started = false;
  let finish: () => void = () => undefined;
  const held = new Promise<void>((done) => {
    finish = done;
  });
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { mentions_only: false })]),
    fauxAssistantMessage("parked"),
    async () => {
      started = true;
      await held;
      return fauxAssistantMessage("late");
    },
  ]);
  await addWorker(harness, { name: "w1", brief: "watch everything" });
  await waitFor(
    () => harness.board.parkState("w1"),
    (park) => park?.mentionsOnly === false,
    "the anything park",
  );
  await harness.actions.post("coordinator", "status update for everyone");
  await waitFor(
    () => started,
    (value) => value,
    "the anything wake turn",
  );
  const during = await harness.actions.post("coordinator", "posted during the turn");

  const shutdown = harness.runtime.shutdown(300);
  finish();
  await shutdown;

  const stopped = await rosterFileRow(harness, "w1");
  assert.equal(stopped?.status, "stopped");
  assert.equal(stopped?.parkedMode, "anything");
  assert.ok((stopped?.parkedOn ?? Number.POSITIVE_INFINITY) < during.seq);
});
