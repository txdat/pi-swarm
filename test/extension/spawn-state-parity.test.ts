import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { MemberState } from "../../src/board/board-store.ts";
import { waitFor } from "../runtime/spawn-fixture.ts";
import { createExtensionHarness, type ExtensionInstance, toolResult } from "./fixture.ts";

/**
 * The states either table may report for a member: the roster's own set without `killed`, which
 * both tables filter out of their rows and only count. Typed by the union the board's table uses, so
 * a set that does not carry `spawning` fails typecheck instead of a test at run time.
 */
const ROSTER_STATES: readonly MemberState[] = ["spawning", "working", "waiting", "stopped"];

interface Row {
  name: string;
  state: MemberState;
  parkedOn: number | null;
}

interface RosterTable {
  members: Row[];
  killedCount: number;
}

interface StatusTable {
  members: Row[];
}

/** The two tables a coordinator reads, as one snapshot of the same moment. */
interface Tables {
  board: RosterTable;
  status: StatusTable;
}

const boardTable = async (instance: ExtensionInstance): Promise<RosterTable> =>
  toolResult<RosterTable>(await instance.call("read_board", { status: true }));

const statusTable = async (instance: ExtensionInstance): Promise<StatusTable> =>
  toolResult<StatusTable>(await instance.call("swarm", { action: "status" }));

const tables = async (instance: ExtensionInstance): Promise<Tables> => ({
  board: await boardTable(instance),
  status: await statusTable(instance),
});

/** One member's row from a table, by name. */
const rowOf = (rows: readonly Row[], name: string): Row => {
  const found = rows.find((row) => row.name === name);
  if (found === undefined) throw new Error(`no "${name}" row in ${JSON.stringify(rows)}`);
  return found;
};

/** Every row's name and state, in the table's own order. */
const statesOf = (rows: readonly Row[]): [string, MemberState][] =>
  rows.map((row) => [row.name, row.state]);

/** Fail when a table reports a state no live roster row can carry. */
const assertLiveRows = (rows: readonly Row[]): void => {
  for (const row of rows) {
    assert.ok(
      ROSTER_STATES.includes(row.state),
      `"${row.name}" reports "${row.state}", which is not a live roster state`,
    );
  }
};

/** `w1` settled in both tables: `waiting`, with no park left on the board's row. */
const waitingInBoth = (view: Tables): boolean =>
  rowOf(view.board.members, "w1").state === "waiting" &&
  rowOf(view.board.members, "w1").parkedOn === null &&
  rowOf(view.status.members, "w1").state === "waiting";

/** The twelve fields a status row reports, sorted, so a row that gains or loses one is named. */
const ROW_FIELDS = [
  "channels",
  "depth",
  "lastPostSeq",
  "lastPostTs",
  "model",
  "name",
  "parkedMode",
  "parkedOn",
  "readSeq",
  "role",
  "spawner",
  "state",
];

/** One untyped status row, so a test can assert the field set a table reports. */
type AnyRow = Record<string, unknown>;

/** One member's row from an untyped table. */
const anyRow = (rows: readonly AnyRow[], name: string): AnyRow => {
  const found = rows.find((row) => row.name === name);
  if (found === undefined) throw new Error(`no "${name}" row in ${JSON.stringify(rows)}`);
  return found;
};

test("the board reports a member as spawning while its session is starting", async (t) => {
  const windows: Tables[] = [];
  let instance: ExtensionInstance | undefined;
  const harness = await createExtensionHarness({
    beforeSession: async () => {
      // The instance is created inside `start()`, so a session created before the test assigned the
      // resolved instance has no tables to read through.
      if (instance === undefined) return;
      windows.push(await tables(instance));
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("working on it")]);
  instance = await harness.start();

  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });

  assert.equal(windows.length, 1);
  const window = windows[0];
  assert.ok(window !== undefined);
  assertLiveRows(window.board.members);
  assertLiveRows(window.status.members);
  assert.equal(rowOf(window.board.members, "w1").state, "spawning");
  assert.equal(rowOf(window.status.members, "w1").state, "spawning");
  assert.equal(rowOf(window.board.members, "coordinator").state, "working");
  assert.equal(rowOf(window.status.members, "coordinator").state, "working");

  const afterAdd = await tables(instance);
  assert.equal(rowOf(afterAdd.board.members, "w1").state, "working");
  assert.equal(rowOf(afterAdd.status.members, "w1").state, "working");

  await harness.sessionFor("w1").waitForIdle();

  const settled = await waitFor(
    () => tables(instance),
    waitingInBoth,
    `"w1" waiting in both tables`,
  );
  assert.equal(rowOf(settled.board.members, "w1").state, "waiting");
  assert.equal(rowOf(settled.board.members, "w1").parkedOn, null);
  assert.equal(rowOf(settled.status.members, "w1").state, "waiting");
});

test("both tables agree member by member while a second worker spawns beside a waiting one", async (t) => {
  const windows: Tables[] = [];
  let instance: ExtensionInstance | undefined;
  const harness = await createExtensionHarness({
    beforeSession: async () => {
      // The instance is created inside `start()`, so a session created before the test assigned the
      // resolved instance has no tables to read through.
      if (instance === undefined) return;
      windows.push(await tables(instance));
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first done")]);
  instance = await harness.start();

  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "first",
    model: harness.modelRef,
  });
  // The second window opens only once the first member's state has settled, so the rows it records
  // separate a `waiting` member from the one being spawned.
  await waitFor(() => tables(instance), waitingInBoth, `"w1" waiting in both tables`);

  harness.respond([fauxAssistantMessage("second done")]);
  await instance.call("swarm", {
    action: "add",
    name: "w2",
    brief: "second",
    model: harness.modelRef,
  });

  const window = windows.at(-1);
  assert.ok(window !== undefined);
  assertLiveRows(window.board.members);
  assertLiveRows(window.status.members);
  assert.deepEqual(statesOf(window.board.members), [
    ["coordinator", "working"],
    ["w1", "waiting"],
    ["w2", "spawning"],
  ]);
  assert.deepEqual(statesOf(window.status.members), [
    ["coordinator", "working"],
    ["w1", "waiting"],
    ["w2", "spawning"],
  ]);
  assert.equal(window.board.killedCount, 0);
});

test("both tables report one row for every live member", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();

  // `w1` parks itself inside its brief turn, so the board holds a park both tables must report.
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
  ]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "stand by",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  harness.respond([fauxAssistantMessage("done")]);
  await instance.call("swarm", {
    action: "add",
    name: "w2",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w2").waitForIdle();

  harness.respond([fauxAssistantMessage("also done")]);
  await instance.call("swarm", {
    action: "add",
    name: "w3",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w3").waitForIdle();
  await instance.call("swarm", { action: "kill", name: "w3" });
  await instance.call("post_message", { text: "a note" });
  await instance.call("read_board", {});

  await waitFor(
    async () =>
      toolResult<{ members: { name: string; state: string }[] }>(
        await instance.call("swarm", { action: "status" }),
      ).members,
    (rows) =>
      ["w1", "w2"].every((name) =>
        rows.some((row) => row.name === name && row.state === "waiting"),
      ),
    `"w1" and "w2" waiting`,
  );

  const board = toolResult<{ members: AnyRow[]; killedCount: number }>(
    await instance.call("read_board", { status: true }),
  );
  const status = toolResult<{ members: AnyRow[]; killedCount: number }>(
    await instance.call("swarm", { action: "status" }),
  );

  // One projection: the two tables report the same rows, field for field.
  assert.deepEqual(board.members, status.members);
  for (const row of board.members) {
    assert.deepEqual(Object.keys(row).sort(), ROW_FIELDS, `row "${String(row.name)}"`);
  }
  assert.equal(
    board.members.some((row) => row.name === "w3"),
    false,
  );
  assert.equal(
    status.members.some((row) => row.name === "w3"),
    false,
  );
  assert.equal(board.killedCount, 1);
  assert.equal(status.killedCount, 1);
  // The parked worker's own park, as the board holds it: `swarm_wait({ since: 1 })` asks for
  // mentions only.
  assert.equal(anyRow(board.members, "w1").parkedOn, 1);
  assert.equal(anyRow(board.members, "w1").parkedMode, "mentions");
});

test("a model switch that resumes a parked worker leaves no park in either table", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
  ]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "stand by",
    model: harness.modelRef,
  });
  await waitFor(
    async () =>
      toolResult<{ members: { name: string; state: string; parkedOn: number | null }[] }>(
        await instance.call("swarm", { action: "status" }),
      ).members,
    (rows) =>
      rows.some((row) => row.name === "w1" && row.state === "waiting" && row.parkedOn === 1),
    `"w1" parked at #1`,
  );

  // The switch resumes the parked worker with its notice, so the park the member held is consumed.
  harness.respond([fauxAssistantMessage("resumed")]);
  await instance.call("swarm", {
    action: "model",
    name: "w1",
    model: harness.modelRefFor("faux-2"),
  });
  await waitFor(
    async () =>
      toolResult<{ members: { name: string; state: string; model: string | null }[] }>(
        await instance.call("swarm", { action: "status" }),
      ).members,
    (rows) =>
      rows.some(
        (row) =>
          row.name === "w1" &&
          row.state === "waiting" &&
          row.model === harness.modelRefFor("faux-2"),
      ),
    `"w1" waiting on its new model`,
  );

  const board = toolResult<{ members: AnyRow[] }>(
    await instance.call("read_board", { status: true }),
  );
  const status = toolResult<{ members: AnyRow[] }>(
    await instance.call("swarm", { action: "status" }),
  );
  for (const rows of [board.members, status.members]) {
    const reported = anyRow(rows, "w1");
    assert.equal(reported.state, "waiting");
    assert.equal(reported.parkedOn, null);
    assert.equal(reported.parkedMode, null);
    assert.equal(reported.model, harness.modelRefFor("faux-2"));
  }

  // A resumed member holds no park, so the post observer is the route that reaches it: the mention
  // is dispatched exactly once, after the brief and the switch notice.
  harness.respond([fauxAssistantMessage("continued")]);
  await instance.call("post_message", { text: "@w1 continue" });
  await waitFor(
    () => harness.prompts.get("w1") ?? [],
    (dispatched) => dispatched.length === 3,
    `"w1" dispatched three times`,
  );
  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 3);
  assert.match(dispatched[0].text, /stand by/);
  assert.match(dispatched[1].text, /switched your model/);
  assert.match(dispatched[2].text, /@w1 continue/);
});
