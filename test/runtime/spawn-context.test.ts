import assert from "node:assert/strict";
import test from "node:test";
import {
  isWorkerSpawn,
  runInWorkerSpawnContext,
  WORKER_SPAWN_SYMBOL,
  type WorkerSpawnAnchor,
} from "../../src/runtime/spawn-context.ts";

test("the spawn guard is visible to a second copy of its module", async () => {
  const copy = (await import(
    new URL("../../src/runtime/spawn-context.ts?copy=1", import.meta.url).href
  )) as typeof import("../../src/runtime/spawn-context.ts");

  assert.equal(isWorkerSpawn(), false);
  assert.equal(copy.isWorkerSpawn(), false);

  const inside = await runInWorkerSpawnContext(async () => ({
    here: isWorkerSpawn(),
    copy: copy.isWorkerSpawn(),
    nextMicrotask: await Promise.resolve().then(() => copy.isWorkerSpawn()),
  }));
  assert.deepEqual(inside, { here: true, copy: true, nextMicrotask: true });

  assert.equal(isWorkerSpawn(), false);
  assert.equal(copy.isWorkerSpawn(), false);

  const anchor = (globalThis as unknown as Record<symbol, WorkerSpawnAnchor>)[WORKER_SPAWN_SYMBOL];
  assert.equal(typeof anchor, "object");
  assert.equal(typeof anchor.storage.getStore, "function");
});

test("parallel work outside the guard never reads a spawn", async () => {
  const observed = await Promise.all([
    runInWorkerSpawnContext(async () => isWorkerSpawn()),
    Promise.resolve().then(() => isWorkerSpawn()),
    Promise.resolve().then(() => isWorkerSpawn()),
  ]);
  assert.deepEqual(observed, [true, false, false]);
});
