import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { test } from "node:test";
import {
  expandNames,
  groupMembers,
  isMonitorName,
  taskNames,
  validateName,
} from "../../src/runtime/names.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import { createSwarmFixture } from "./fixture.ts";

function nameError(name: string): Error {
  try {
    validateName(name);
  } catch (error) {
    assert.ok(error instanceof Error, `validateName("${name}") threw ${String(error)}`);
    return error;
  }
  assert.fail(`validateName("${name}") did not throw`);
}

test("legal and illegal names are told apart by the roster rule", () => {
  for (const name of ["a", "w1", "helper-2", "a1_b-c", "abcdefghijklmnopqrstuvwx"]) {
    assert.doesNotThrow(() => validateName(name), `validateName("${name}")`);
  }
  for (const name of ["", "-a", "_a", "A", "a b", "abcdefghijklmnopqrstuvwxy", "a.b"]) {
    const error = nameError(name);
    assert.ok(error.message.includes(`"${name}"`), `message names ${name}: ${error.message}`);
    assert.ok(error.message.includes("[a-z0-9]"), `message names the rule: ${error.message}`);
  }
});

test("reserved names are rejected whichever way they are written", () => {
  for (const name of ["all", "coordinator", "coordinator-1"]) {
    const error = nameError(name);
    assert.ok(error.message.includes(name), `message names ${name}: ${error.message}`);
    assert.ok(error.message.includes("reserved"), `message says reserved: ${error.message}`);
  }
  assert.doesNotThrow(() => validateName("coordinatorx"));
});

test("isMonitorName matches monitor and numbered monitors only", () => {
  assert.equal(isMonitorName("monitor"), true);
  assert.equal(isMonitorName("monitor-1"), true);
  assert.equal(isMonitorName("monitor-42"), true);
  assert.equal(isMonitorName("mon"), false);
  assert.equal(isMonitorName("monitor-a"), false);
  assert.equal(isMonitorName("monitor-1-helper"), false);
});

test("groupMembers matches <prefix>-<digits> only", () => {
  const members = [
    { name: "w" },
    { name: "w-1" },
    { name: "w-2" },
    { name: "w-1-helper" },
    { name: "w-abc" },
    { name: "other-1" },
  ];
  assert.deepEqual(
    groupMembers(members, "w").map((m) => m.name),
    ["w-1", "w-2"],
  );
});

test("expand names suffixes only a batch larger than one", () => {
  assert.deepEqual(expandNames("w", 1), ["w"]);
  assert.deepEqual(expandNames("w", 3), ["w-1", "w-2", "w-3"]);
  assert.deepEqual(expandNames("helper", 2), ["helper-1", "helper-2"]);
});

test("task names always suffix including a single task", () => {
  assert.deepEqual(taskNames("w", ["scan"]), ["w-1"]);
  assert.deepEqual(taskNames("w", ["scan", "fix"]), ["w-1", "w-2"]);
});

test("an invalid batch rejects and leaves no roster behind", async () => {
  const fixture = await createSwarmFixture();
  try {
    assert.throws(() => expandNames("w", 0), /positive integer/);
    assert.throws(() => expandNames("w", 1.5), /positive integer/);
    assert.throws(() => expandNames("abcdefghijklmnopqrstuv", 10), /abcdefghijklmnopqrstuv-10/);
    const nine = expandNames("abcdefghijklmnopqrstuv", 9);
    assert.equal(nine.length, 9);
    for (const name of nine) assert.doesNotThrow(() => validateName(name));
    assert.throws(() => taskNames("w", []), Error);

    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    assert.equal(store.members().length, 1);
    await assert.rejects(stat(fixture.swarmDir), { code: "ENOENT" });
  } finally {
    await fixture.cleanup();
  }
});
