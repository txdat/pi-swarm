import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { MemberState } from "../../src/board/board-store.ts";
import { awaitSilentNotice, waitFor } from "../runtime/spawn-fixture.ts";
import {
  createExtensionHarness,
  type ExtensionInstance,
  type ParsedStatus,
  type ParsedStatusRow,
  parseStatus,
} from "./fixture.ts";

const ROSTER_STATES: readonly MemberState[] = ["spawning", "working", "waiting", "stopped"];

interface Tables {
  board: ParsedStatus;
  status: ParsedStatus;
}

const boardTable = async (instance: ExtensionInstance) =>
  parseStatus(await instance.call("read_board", { status: true }));

const statusTable = async (instance: ExtensionInstance) =>
  parseStatus(await instance.call("swarm", { action: "status" }));

const tables = async (instance: ExtensionInstance): Promise<Tables> => ({
  board: await boardTable(instance),
  status: await statusTable(instance),
});

const rowOf = (rows: readonly ParsedStatusRow[], name: string): ParsedStatusRow => {
  const found = rows.find((row) => row.name === name);
  if (found === undefined) throw new Error(`no "${name}" row in ${JSON.stringify(rows)}`);
  return found;
};

const statesOf = (rows: readonly ParsedStatusRow[]): [string, string][] =>
  rows.map((row) => [row.name, row.state]);

const assertLiveRows = (rows: readonly ParsedStatusRow[]): void => {
  for (const row of rows) {
    assert.ok(
      ROSTER_STATES.includes(row.state as MemberState),
      `"${row.name}" reports "${row.state}", which is not a live roster state`,
    );
  }
};

const waitingInBoth = (view: Tables): boolean =>
  rowOf(view.board.members, "w1").state === "waiting" &&
  rowOf(view.status.members, "w1").state === "waiting";

test("the board reports a member as spawning while its session is starting", async (t) => {
  const windows: Tables[] = [];
  let instance: ExtensionInstance | undefined;
  const harness = await createExtensionHarness({
    beforeSession: async () => {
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
  assert.equal(rowOf(window.board.members, "coordinator").state, "waiting");
  assert.equal(rowOf(window.status.members, "coordinator").state, "waiting");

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
  assert.equal(rowOf(settled.board.members, "w1").parkedOn, 1);
  assert.equal(rowOf(settled.status.members, "w1").state, "waiting");
});

test("both tables agree member by member while a second worker spawns beside a waiting one", async (t) => {
  const windows: Tables[] = [];
  let instance: ExtensionInstance | undefined;
  const harness = await createExtensionHarness({
    beforeSession: async () => {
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
    ["coordinator", "waiting"],
    ["w1", "waiting"],
    ["w2", "spawning"],
  ]);
  assert.deepEqual(statesOf(window.status.members), [
    ["coordinator", "waiting"],
    ["w1", "waiting"],
    ["w2", "spawning"],
  ]);
  assert.equal(window.board.killedCount, 0);
});

test("both tables report identical compact rows for every live member", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start();

  harness.respond([fauxAssistantMessage("done")]);
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");

  harness.respond([fauxAssistantMessage("also done")]);
  await instance.call("swarm", {
    action: "add",
    name: "w3",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w3").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w3");
  await instance.call("swarm", { action: "kill", name: "w3" });
  await instance.call("post_message", { text: "a note" });
  await instance.call("read_board", {});

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 6, mentions_only: false })]),
    fauxAssistantMessage("parked"),
  ]);
  await instance.call("swarm", {
    action: "add",
    name: "w2",
    brief: "stand by",
    model: harness.modelRef,
  });
  await harness.sessionFor("w2").waitForIdle();

  await waitFor(
    async () => (await statusTable(instance)).members,
    (rows) =>
      ["w1", "w2"].every((name) =>
        rows.some((row) => row.name === name && row.state === "waiting"),
      ),
    `"w1" and "w2" waiting`,
  );

  const boardRaw = await instance.call("read_board", { status: true });
  const statusRaw = await instance.call("swarm", { action: "status" });
  assert.equal(boardRaw.content[0].text, statusRaw.content[0].text);

  const board = parseStatus(boardRaw);
  assert.equal(board.killedCount, 1);
  assert.equal(
    board.members.some((row) => row.name === "w3"),
    false,
  );
  assert.equal(rowOf(board.members, "w1").parkedOn, 1);
  assert.equal(rowOf(board.members, "w1").parkedMode, "mentions");
  assert.equal(rowOf(board.members, "w2").parkedOn, 6);
  assert.equal(rowOf(board.members, "w2").parkedMode, "anything");
  assert.equal(rowOf(board.members, "w1").workspace.mode, "inherit");
  assert.equal(rowOf(board.members, "w1").workspace.path, harness.repo);
});

test("a model switch resumes a parked worker and auto-parks again on settle", async (t) => {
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
    async () => (await statusTable(instance)).members,
    (rows) =>
      rows.some((row) => row.name === "w1" && row.state === "waiting" && row.parkedOn === 1),
    `"w1" parked at #1`,
  );

  harness.respond([fauxAssistantMessage("resumed")]);
  await instance.call("swarm", {
    action: "model",
    name: "w1",
    model: harness.modelRefFor("faux-2"),
  });
  await waitFor(
    async () => (await statusTable(instance)).members,
    (rows) =>
      rows.some(
        (row) =>
          row.name === "w1" &&
          row.state === "waiting" &&
          row.model === harness.modelRefFor("faux-2"),
      ),
    `"w1" waiting on its new model`,
  );

  const board = await boardTable(instance);
  const status = await statusTable(instance);
  for (const rows of [board.members, status.members]) {
    const reported = rowOf(rows, "w1");
    assert.equal(reported.state, "waiting");
    assert.equal(reported.parkedOn, 1);
    assert.equal(reported.parkedMode, "mentions");
    assert.equal(reported.model, harness.modelRefFor("faux-2"));
  }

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
