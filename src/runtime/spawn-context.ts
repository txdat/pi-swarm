import type { AsyncLocalStorage } from "node:async_hooks";

/** The process-global key every copy of this module reads its storage from. */
export const WORKER_SPAWN_SYMBOL = Symbol.for("pi-swarm.workerSpawnContext");

export interface WorkerSpawnAnchor {
  storage: AsyncLocalStorage<boolean>;
}

/** Some work to run, typed so a stub needs no arrow signature. */
export interface WorkerSpawnRun<T> {
  (): T;
}

/** Whether the current async context is creating a worker session. */
export function isWorkerSpawn(): boolean {
  throw new Error("the worker spawn context is not implemented");
}

/** Run a worker session's creation inside the process-global spawn context. */
export function runInWorkerSpawnContext<T>(_run: WorkerSpawnRun<T>): T {
  throw new Error("the worker spawn context is not implemented");
}
