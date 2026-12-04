import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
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
