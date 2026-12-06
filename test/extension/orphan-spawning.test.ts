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
  parseStatus,
  writeRoster,
} from "./fixture.ts";

interface RosterRow {
  name: string;
  status: string;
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

const rosterStatus = async (swarmDir: string, name: string): Promise<string | undefined> =>
  (await rosterRows(swarmDir)).find((row) => row.name === name)?.status;

const statusRow = async (instance: ExtensionInstance, name: string): Promise<StatusRow> => {
  const view = parseStatus(await instance.call("read_board", { status: true }));
  const row = view.members.find((entry) => entry.name === name);
  if (row === undefined) throw new Error(`no board status row for "${name}"`);
  return row;
};

test("a crash-orphaned spawning row is healed to stopped when the swarm opens", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "spawning", sessionFile: null }),
    member("w2", { state: "killed" }),
  ]);

  const instance = await harness.start();

  assert.equal(await rosterStatus(harness.swarmDir, "w1"), "stopped");
  assert.equal(await rosterStatus(harness.swarmDir, "w2"), "killed");
  const healed = await statusRow(instance, "w1");
  assert.equal(healed.state, "stopped");
  assert.equal(healed.parkedOn, 0);
  const view = parseStatus(await instance.call("read_board", { status: true }));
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
    (await rosterRows(harness.swarmDir)).map((row) => [row.name, row.status]),
    [
      ["coordinator", "active"],
      ["w1", "stopped"],
      ["w2", "active"],
    ],
  );
});
