import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { SwarmOrchestrator } from "./orchestrator.ts";
import type { WorkerRuntime } from "./worker-runtime.ts";

export interface WorkerToolBinding {
  caller: string;
  orchestrator: SwarmOrchestrator;
  runtime: WorkerRuntime;
}

export const createWorkerTools = (_binding: WorkerToolBinding): ToolDefinition[] => {
  throw new Error("the worker tools are not implemented");
};
