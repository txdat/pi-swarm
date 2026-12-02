import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createExtensionHarness } from "./fixture.ts";

interface RosterDocument {
  members: { name: string }[];
}

const readRoster = async (swarmDir: string): Promise<RosterDocument> =>
  JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as RosterDocument;

const liveNames = Array.from({ length: 8 }, (_, index) => `w${index + 1}`);

test("the extension maxLiveWorkers option refuses the second worker", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  const instance = await harness.start({ maxLiveWorkers: 1 });
  const added = await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  assert.match(added.content[0]?.text ?? "", /w1/);

  await assert.rejects(
    () =>
      instance.call("swarm", {
        action: "add",
        name: "w2",
        brief: "work",
        model: harness.modelRef,
      }),
    /cannot add 1 worker: 1 live \(maxLiveWorkers 1\)/,
  );

  assert.equal(harness.sessionsFor("w1").length, 1);
  assert.equal(harness.sessionsFor("w2").length, 0);
  assert.deepEqual(
    (await readRoster(harness.swarmDir)).members.map((row) => row.name),
    ["coordinator", "w1"],
  );
});

test("an extension without the option uses the default cap of 8", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  // A restored roster marks every non-coordinator row stopped, so the eight live workers are
  // spawned through the tool and each of their turns gets one scripted answer.
  harness.respond(liveNames.map(() => fauxAssistantMessage("acknowledged")));

  const instance = await harness.start();
  for (const name of liveNames) {
    const added = await instance.call("swarm", {
      action: "add",
      name,
      brief: "work",
      model: harness.modelRef,
    });
    assert.match(added.content[0]?.text ?? "", new RegExp(name));
  }

  await assert.rejects(
    () =>
      instance.call("swarm", {
        action: "add",
        name: "w9",
        brief: "work",
        model: harness.modelRef,
      }),
    /cannot add 1 worker: 8 live \(maxLiveWorkers 8\)/,
  );

  assert.deepEqual([...harness.sessions.keys()], liveNames);
  assert.equal(harness.sessionsFor("w9").length, 0);
  assert.deepEqual(
    (await readRoster(harness.swarmDir)).members.map((row) => row.name),
    ["coordinator", ...liveNames],
  );
});
