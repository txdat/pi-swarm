import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  coordinator,
  createExtensionHarness,
  type ExtensionInstance,
  member,
  toolResult,
  writeRoster,
} from "./fixture.ts";

interface RosterRow {
  name: string;
  state: string;
}

interface StatusRow {
  name: string;
  state: string;
  parkedOn: number | null;
}

const rosterRows = async (swarmDir: string): Promise<RosterRow[]> => {
  const document = JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as {
    members: RosterRow[];
  };
  return document.members;
};

const rosterState = async (swarmDir: string, name: string): Promise<string | undefined> =>
  (await rosterRows(swarmDir)).find((row) => row.name === name)?.state;

/** One member's row as `read_board({ status: true })` reports it, with its live board park. */
const statusRow = async (instance: ExtensionInstance, name: string): Promise<StatusRow> => {
  const view = toolResult<{ kind: "roster"; members: StatusRow[] }>(
    await instance.call("read_board", { status: true }),
  );
  const row = view.members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no board status row for "${name}"`);
  return row;
};

test("a crash-orphaned spawning row is healed to stopped when the swarm opens", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // The row a crash leaves behind: `RosterStore.add` writes `spawning` with no session file, and a
  // spawn's single `working` update is exactly what a crash before it loses.
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "spawning", sessionFile: null }),
    member("w2", { state: "killed" }),
  ]);

  const instance = await harness.start();

  assert.equal(await rosterState(harness.swarmDir, "w1"), "stopped");
  // Every other row keeps the treatment it had: a killed row is neither healed nor re-parked.
  assert.equal(await rosterState(harness.swarmDir, "w2"), "killed");
  const healed = await statusRow(instance, "w1");
  assert.equal(healed.state, "stopped");
  // A `stopped` row re-registers its board park at the head it may see, which is the route a
  // mention revives it through; a row left `spawning` was skipped, so no mention could reach it.
  assert.equal(healed.parkedOn, 0);
  // The killed row keeps its own treatment: it stays out of the board's live table, and no park is
  // re-registered for it.
  const view = toolResult<{ killedCount: number; members: { name: string }[] }>(
    await instance.call("read_board", { status: true }),
  );
  assert.equal(view.killedCount, 1);
  assert.deepEqual(
    view.members.map((row) => row.name),
    ["coordinator", "w1"],
  );
});

test("a healed spawning row frees the worker slot it held before the crash", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "spawning", sessionFile: null }),
  ]);

  // One slot: the orphan row alone saturates it, so the spawn below only succeeds once the row no
  // longer counts as live.
  const instance = await harness.start({ maxLiveWorkers: 1 });
  const added = await instance.call("swarm", {
    action: "add",
    name: "w2",
    brief: "work",
    model: harness.modelRef,
  });

  assert.match(added.content[0]?.text ?? "", /w2/);
  assert.equal(harness.sessionsFor("w2").length, 1);
  assert.equal(harness.sessionsFor("w1").length, 0);
  assert.deepEqual(
    (await rosterRows(harness.swarmDir)).map((row) => [row.name, row.state]),
    [
      ["coordinator", "working"],
      ["w1", "stopped"],
      ["w2", "working"],
    ],
  );
});
