import assert from "node:assert/strict";
import test from "node:test";
import { createExtensionHarness } from "./fixture.ts";

interface ModelsResult {
  all: boolean;
  current: string | null;
  models: string[];
}

/** The `swarm(models)` tool result carries its payload as JSON text in one content block. */
const modelsOf = (result: { content: { type: string; text: string }[] }): ModelsResult => {
  const text = result.content[0]?.text;
  assert.ok(text !== undefined, "the tool result has no text block");
  return JSON.parse(text) as ModelsResult;
};

test("swarm(models) follows the session's scope and lists every available model without one", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const scoped = harness.faux.getModel("faux-2");
  assert.ok(scoped !== undefined);
  const scopedSession = await harness.start({ scopedModels: [scoped] });

  assert.deepEqual(modelsOf(await scopedSession.call("swarm", { action: "models" })), {
    all: false,
    current: harness.modelRef,
    models: [harness.modelRefFor("faux-2")],
  });
  assert.deepEqual(modelsOf(await scopedSession.call("swarm", { action: "models", all: true })), {
    all: true,
    current: harness.modelRef,
    models: [harness.modelRefFor("faux-1"), harness.modelRefFor("faux-2")],
  });

  const unscopedSession = await harness.start();
  assert.deepEqual(modelsOf(await unscopedSession.call("swarm", { action: "models" })), {
    all: false,
    current: harness.modelRef,
    models: [harness.modelRefFor("faux-1"), harness.modelRefFor("faux-2")],
  });
});
