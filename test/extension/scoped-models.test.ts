import assert from "node:assert/strict";
import test from "node:test";
import { createExtensionHarness } from "./fixture.ts";

interface ModelsResult {
  current: string | null;
  models: string[];
}

/** The `swarm(models)` tool result carries compact lines: `current: <ref>` followed by model refs. */
const modelsOf = (result: { content: { type: string; text: string }[] }): ModelsResult => {
  const text = result.content[0]?.text;
  assert.ok(text !== undefined, "the tool result has no text block");
  const lines = text.split("\n");
  const current = lines[0]?.replace(/^current: /, "") ?? "";
  return {
    current: current === "(none)" ? null : current,
    models: lines.slice(1).filter((line) => line !== "" && line !== "(none)"),
  };
};

test("swarm(models) follows the session's scope and lists every available model without one", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const scoped = harness.faux.getModel("faux-2");
  assert.ok(scoped !== undefined);
  const scopedSession = await harness.start({ scopedModels: [scoped] });

  assert.deepEqual(modelsOf(await scopedSession.call("swarm", { action: "models" })), {
    current: harness.modelRef,
    models: [harness.modelRefFor("faux-2")],
  });
  assert.deepEqual(modelsOf(await scopedSession.call("swarm", { action: "models", all: true })), {
    current: `${harness.modelRef} (all)`,
    models: [harness.modelRefFor("faux-1"), harness.modelRefFor("faux-2")],
  });

  await scopedSession.emit("session_shutdown", { reason: "reload" });
  const unscopedSession = await harness.start();
  assert.deepEqual(modelsOf(await unscopedSession.call("swarm", { action: "models" })), {
    current: harness.modelRef,
    models: [harness.modelRefFor("faux-1"), harness.modelRefFor("faux-2")],
  });
});
