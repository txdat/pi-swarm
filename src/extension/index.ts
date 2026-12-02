import type { ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionFactory } from "../runtime/worker-runtime.ts";

/** The seams a host or a test can replace; production uses every default. */
export interface SwarmExtensionOptions {
  /** The Pi agent directory; defaults to `getAgentDir()`. */
  agentDir?: string;
  /** The streaming runtime worker sessions use; opened from `agentDir` when omitted. */
  modelRuntime?: ModelRuntime;
  /** Creates a worker's session; defaults to the real `createAgentSession`. */
  createSession?: SessionFactory;
  /** Whether worker sessions load the host's other extensions; defaults to `"load"`. */
  workerExtensions?: "load" | "none";
  /** The shutdown grace deadline in milliseconds; defaults to `DEFAULT_SHUTDOWN_TIMEOUT_MS`. */
  shutdownTimeoutMs?: number;
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;

export const createSwarmExtension = (
  _pi: ExtensionAPI,
  _options?: SwarmExtensionOptions,
): void => {
  // The session binding, tool registration, and lifecycle handlers are implemented in later steps.
};

export default createSwarmExtension;
