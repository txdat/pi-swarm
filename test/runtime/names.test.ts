import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { test } from "node:test";
import { SwarmError } from "../../src/runtime/errors.ts";
import { expandNames, taskNames, validateName } from "../../src/runtime/names.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import { createSwarmFixture } from "./fixture.ts";

/** The error validateName threw for one name. */
function nameError(name: string): SwarmError {
  try {
    validateName(name);
  } catch (error) {
    assert.ok(error instanceof SwarmError, `validateName("${name}") threw ${String(error)}`);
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
    assert.throws(() => expandNames("abcdefghijklmnopqrstuvw", 10), /abcdefghijklmnopqrstuvw-10/);
    const nine = expandNames("abcdefghijklmnopqrstuvw", 9);
    assert.equal(nine.length, 9);
    for (const name of nine) assert.doesNotThrow(() => validateName(name));
    assert.throws(() => taskNames("w", []), SwarmError);

    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    assert.equal(store.members().length, 1);
    await assert.rejects(stat(fixture.swarmDir), { code: "ENOENT" });
  } finally {
    await fixture.cleanup();
  }
});
