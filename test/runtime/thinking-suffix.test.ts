import assert from "node:assert/strict";
import test from "node:test";
import { parseModelRef, resolveModelRef } from "../../src/runtime/worker-session.ts";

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

test("an exact provider/id keeps priority over a same-string model id", () => {
  const exact = { provider: "p", id: "m" };
  const models = [exact, { provider: "q", id: "p/m" }];
  assert.deepEqual(resolveModelRef("p/m", models), { status: "resolved", model: exact });
  assert.deepEqual(resolveModelRef("p/m:high", models), {
    status: "resolved",
    model: exact,
    thinkingLevel: "high",
  });
});

test("a vendor-qualified model id resolves under its provider with a thinking suffix", () => {
  const deploy = { provider: "deploy", id: "deepseek-ai/deepseek-v4.1-flash-1214" };
  const models = [deploy];
  assert.deepEqual(resolveModelRef("deepseek-ai/deepseek-v4.1-flash-1214:high", models), {
    status: "resolved",
    model: deploy,
    thinkingLevel: "high",
  });
  assert.deepEqual(resolveModelRef("deepseek-ai/deepseek-v4.1-flash-1214", models), {
    status: "resolved",
    model: deploy,
  });
});

test("a thinking suffix works when the model id contains slash and colon", () => {
  const exacto = { provider: "or", id: "qwen/qwen3-coder:exacto" };
  const models = [exacto];
  assert.deepEqual(resolveModelRef("qwen/qwen3-coder:exacto", models), {
    status: "resolved",
    model: exacto,
  });
  assert.deepEqual(resolveModelRef("qwen/qwen3-coder:exacto:high", models), {
    status: "resolved",
    model: exacto,
    thinkingLevel: "high",
  });
});

test("an ambiguous model id reports every candidate provider/id", () => {
  const models = [
    { provider: "alpha", id: "shared" },
    { provider: "beta", id: "shared" },
  ];
  assert.deepEqual(resolveModelRef("shared", models), { status: "ambiguous", candidates: models });
  assert.deepEqual(resolveModelRef("shared:high", models), {
    status: "ambiguous",
    candidates: models,
  });
});

test("an unknown model id is not found", () => {
  const models = [{ provider: "deploy", id: "deepseek-ai/deepseek-v4.1-flash-1214" }];
  assert.deepEqual(resolveModelRef("missing-id", models), { status: "not-found" });
  assert.deepEqual(resolveModelRef("deepseek-ai/missing:high", models), { status: "not-found" });
});

test("an id match prefers available models over an unavailable duplicate", () => {
  const alpha = { provider: "alpha", id: "shared" };
  const beta = { provider: "beta", id: "shared" };
  const models = [alpha, beta];
  const available = new Set(["alpha/shared"]);
  assert.deepEqual(resolveModelRef("shared", models, available), {
    status: "resolved",
    model: alpha,
  });
  assert.deepEqual(resolveModelRef("shared:high", models, available), {
    status: "resolved",
    model: alpha,
    thinkingLevel: "high",
  });
  assert.deepEqual(resolveModelRef("shared", models, new Set(["gamma/shared"])), {
    status: "ambiguous",
    candidates: models,
  });
});
