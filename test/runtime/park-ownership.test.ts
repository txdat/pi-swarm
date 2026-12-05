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
  row,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

/** One member's row from the board's own status table, the table that owns the live park. */
const boardRow = (harness: SpawnHarness, name: string) => {
  const status = harness.board.readBoard({ member: "coordinator", status: true });
  assert.equal(status.kind, "roster");
  if (status.kind !== "roster") throw new Error("the board reported no status table");
  const found = status.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no board row for "${name}"`);
  return found;
};

/** One member's durable `roster.json` row, as the file holds it now. */
const rosterFileRow = async (harness: SpawnHarness, name: string) => {
  const document = await readRoster(path.join(harness.swarmDir, "roster.json"));
  return document.members.find((member) => member.name === name);
};

/** One worker spawned and settled, with no park of its own. */
const settledWorker = async (harness: SpawnHarness): Promise<void> => {
  harness.respond([fauxAssistantMessage("standing by")]);
  await addWorker(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
};

test("a live member's reported park is the board's, never the roster's copy", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  await settledWorker(harness);
  // A park point on the roster row the board does not hold: what a session that wrote its own copy
  // of the park leaves behind, and what neither table may report.
  await harness.roster.update("w1", { parkedOn: 3 });

  const withoutBoardPark = await row(harness, "w1");
  const boardWithoutPark = boardRow(harness, "w1");
  assert.equal(withoutBoardPark.state, "waiting");
  assert.equal(withoutBoardPark.parkedOn, null);
  assert.equal(withoutBoardPark.parkedMode, null);
  assert.equal(boardWithoutPark.parkedOn, null);
  assert.equal(boardWithoutPark.parkedMode, null);

  // The other direction: a board park the roster row does not carry is the one both tables report.
  const park = harness.board.wait({ member: "w1", since: 5, mentionsOnly: false });
  const withBoardPark = await row(harness, "w1");
  const boardWithPark = boardRow(harness, "w1");
  assert.deepEqual(park, { status: "parked", since: 5, mentionsOnly: false });
  for (const reported of [withBoardPark, boardWithPark]) {
    assert.equal(reported.parkedOn, 5);
    assert.equal(reported.parkedMode, "anything");
  }
});

test("only the stopped transitions write a park point", async (t) => {
  // A suspension records the point its board park sits at, and the revival and settle that follow
  // write no point of their own, so the row keeps the suspension's value while the member is live.
  const suspended = await createSpawnHarness({ idleTimeoutMs: 600 });
  t.after(suspended.cleanup);
  suspended.respond([fauxAssistantMessage("watching"), fauxAssistantMessage("awake")]);
  await addWorker(suspended, { name: "w1", brief: "stand by" });
  await waitFor(
    () => rosterFileRow(suspended, "w1"),
    (member) => member?.state === "stopped",
    `"w1" suspended`,
  );
  const stopped = await rosterFileRow(suspended, "w1");
  assert.equal(stopped?.state, "stopped");
  assert.equal(stopped?.parkedOn, 1);

  await suspended.runtime.post("coordinator", "@w1 wake up");
  await awaitRow(suspended, "w1", (member) => member.state === "waiting");
  const revived = await rosterFileRow(suspended, "w1");
  assert.equal(revived?.state, "waiting");
  assert.equal(revived?.parkedOn, 1);

  // A shutdown records the park point the board holds with each surviving member's stopped row.
  const parked = await createSpawnHarness();
  t.after(parked.cleanup);
  await settledWorker(parked);
  assert.equal((await parked.runtime.wait("w1", 1)).status, "parked");
  await parked.runtime.shutdown(200);
  const stoppedWithPark = await rosterFileRow(parked, "w1");
  assert.equal(stoppedWithPark?.state, "stopped");
  assert.equal(stoppedWithPark?.parkedOn, 1);

  // A point the board no longer holds is replaced with none, so a graceful restart re-parks the
  // member at the head it may see instead of behind a mention it already took.
  const stale = await createSpawnHarness();
  t.after(stale.cleanup);
  await settledWorker(stale);
  await stale.roster.update("w1", { parkedOn: 9 });
  await stale.runtime.shutdown(200);
  const stoppedWithStalePoint = await rosterFileRow(stale, "w1");
  assert.equal(stoppedWithStalePoint?.state, "stopped");
  assert.equal(stoppedWithStalePoint?.parkedOn, null);
});
