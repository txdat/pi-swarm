import assert from "node:assert/strict";
import test from "node:test";
import { createSwarmActions } from "../../src/extension/session.ts";
import { MAX_MODELS_LISTED, MAX_MODELS_SUGGESTED } from "../../src/runtime/tools.ts";
import { createSpawnHarness } from "./spawn-fixture.ts";

const many = Array.from({ length: 500 }, (_, index) => ({
  provider: `provider-${index % 7}`,
  id: `model-${String(index).padStart(3, "0")}`,
}));

const toolText = (result: unknown): string =>
  (result as { content: { text: string }[] }).content[0]?.text ?? "";

test("swarm models lists at most MAX_MODELS_LISTED refs and counts the rest (F33)", async (t) => {
  const harness = await createSpawnHarness({ allModels: () => many });
  t.after(harness.cleanup);
  const swarm = harness.tools.get("coordinator")?.find((tool) => tool.name === "swarm");
  assert.ok(swarm !== undefined);

  const text = toolText(
    await swarm.execute(
      "call",
      { action: "models", all: true } as never,
      undefined,
      undefined,
      {} as never,
    ),
  );
  const lines = text.split("\n");
  assert.equal(lines.length, 1 + MAX_MODELS_LISTED + 1);
  assert.equal(lines.at(-1), `… (${many.length - MAX_MODELS_LISTED} more)`);
});

test("an unknown model suggests at most MAX_MODELS_SUGGESTED refs (F33)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const actions = createSwarmActions({
    roster: harness.roster,
    board: harness.board,
    runtime: harness.runtime,
    availableModels: () => many,
    allModels: () => many,
    scopedModels: () => [],
    setCoordinatorModel: async () => true,
  });

  for (const attempt of [
    () => actions.add("coordinator", { name: "w1", brief: "b", model: "nope/x" }),
    () => actions.model("coordinator", { name: "coordinator", model: "nope/x" }),
  ]) {
    await assert.rejects(attempt, (error: Error) => {
      assert.match(error.message, new RegExp(`… \\(${many.length - MAX_MODELS_SUGGESTED} more\\)`));
      assert.equal(error.message.split(", ").length, MAX_MODELS_SUGGESTED + 1);
      assert.ok(error.message.length < 1_000, `${error.message.length} chars`);
      return true;
    });
  }
});
