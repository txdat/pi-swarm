import assert from "node:assert/strict";
import test from "node:test";
import { parseModelRef } from "../../src/runtime/worker-session.ts";

const among =
  (...refs: string[]) =>
  (provider: string, id: string) =>
    refs.find((ref) => ref === `${provider}/${id}`);

test("a trailing thinking level resolves only when the whole reference names no model", () => {
  assert.deepEqual(parseModelRef("p/m:high", among("p/m")), {
    model: "p/m",
    thinkingLevel: "high",
  });
  assert.deepEqual(parseModelRef("p/m", among("p/m")), { model: "p/m" });
  // Like Pi's resolver, an id that itself ends in `:<level>` wins over the suffix.
  assert.deepEqual(parseModelRef("p/m:high", among("p/m", "p/m:high")), { model: "p/m:high" });
});

test("a suffix that is not a thinking level stays part of the id", () => {
  assert.deepEqual(parseModelRef("or/qwen/coder:exacto", among("or/qwen/coder:exacto")), {
    model: "or/qwen/coder:exacto",
  });
  assert.equal(parseModelRef("p/m:turbo", among("p/m")), undefined);
  assert.equal(parseModelRef("p/m:low:turbo", among("p/m")), undefined);
});
