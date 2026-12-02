import { AsyncLocalStorage } from "node:async_hooks";

/** The process-global key every copy of this module reads its storage from. */
export const WORKER_SPAWN_SYMBOL = Symbol.for("pi-swarm.workerSpawnContext");

export interface WorkerSpawnAnchor {
  storage: AsyncLocalStorage<boolean>;
}

/** Some work to run, typed so a stub needs no arrow signature. */
export type WorkerSpawnRun<T> = () => T;

/**
 * The one storage every copy of this module shares. Pi 1.7.0 re-evaluates a package's modules with
 * `jiti({ moduleCache: false })` when a `share`/`branch` worker spawns in another `cwd`, so a
 * module-local store would start empty in that copy and the worker would mount this extension —
 * the recursion the guard exists to prevent. Storing the anchor object through `Symbol.for` keeps
 * one storage even when two copies initialize at the same time.
 */
const anchor = (): WorkerSpawnAnchor => {
  const scope = globalThis as unknown as Record<symbol, WorkerSpawnAnchor | undefined>;
  const existing = scope[WORKER_SPAWN_SYMBOL];
  if (existing !== undefined) return existing;
  const created: WorkerSpawnAnchor = { storage: new AsyncLocalStorage<boolean>() };
  scope[WORKER_SPAWN_SYMBOL] = created;
  return created;
};

/** Whether the current async context is creating a worker session. */
export function isWorkerSpawn(): boolean {
  return anchor().storage.getStore() === true;
}

/** Run a worker session's creation inside the process-global spawn context. */
export function runInWorkerSpawnContext<T>(run: WorkerSpawnRun<T>): T {
  return anchor().storage.run(true, run);
}
