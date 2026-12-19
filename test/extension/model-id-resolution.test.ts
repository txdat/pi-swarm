import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createExtensionHarness, parseModel } from "./fixture.ts";

const VENDOR_ID = "deepseek-ai/deepseek-v4.1-flash-1214";
const VENDOR_REF = `${VENDOR_ID}:high`;

const rosterModel = async (swarmDir: string, name: string): Promise<string | null> => {
  const document = JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as {
    members: { name: string; model: string | null }[];
  };
  const row = document.members.find((entry) => entry.name === name);
  assert.ok(row !== undefined, `no roster.json row for "${name}"`);
  return row.model;
};

test("a coordinator swarm(model) switch resolves a vendor-qualified model id and thinking suffix", async (t) => {
  const harness = await createExtensionHarness({
    provider: "deploy",
    models: [{ id: "other-model" }, { id: VENDOR_ID, reasoning: true }],
  });
  t.after(harness.cleanup);
  const instance = await harness.start();

  const switched = parseModel(await instance.call("swarm", { action: "model", model: VENDOR_REF }));

  assert.equal(switched.model, `deploy/${VENDOR_REF}`);
  assert.equal(instance.ctx.model?.provider, "deploy");
  assert.equal(instance.ctx.model?.id, VENDOR_ID);
  assert.deepEqual(instance.pi.thinkingLevels, ["high"]);
  assert.equal(await rosterModel(harness.swarmDir, "coordinator"), `deploy/${VENDOR_ID}`);
});

test("swarm add spawns with a vendor-qualified model id from the extension", async (t) => {
  const harness = await createExtensionHarness({
    provider: "deploy",
    models: [{ id: "other-model" }, { id: VENDOR_ID, reasoning: true }],
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start();

  await instance.call("swarm", { action: "add", name: "w1", brief: "work", model: VENDOR_REF });
  const session = harness.sessionFor("w1");
  await session.waitForIdle();

  assert.equal(session.model?.provider, "deploy");
  assert.equal(session.model?.id, VENDOR_ID);
  assert.equal(session.thinkingLevel, "high");
  assert.equal(await rosterModel(harness.swarmDir, "w1"), `deploy/${VENDOR_REF}`);
});
