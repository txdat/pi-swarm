/** The file a user may write under the agent directory to configure pi-swarm. */
export const USER_CONFIG_FILE = "pi-swarm.json";

/** The user-facing settings a host may pass explicitly or a user may write in the file. */
export interface UserSettings {
  maxLiveWorkers?: number;
  workerExtensions?: "load" | "none";
  shutdownTimeoutMs?: number;
  watchdog?: { intervalMs?: number };
}

/** The flat settings the extension runs with, after the file and the host's own values merge. */
export interface ResolvedSettings {
  maxLiveWorkers?: number;
  workerExtensions?: "load" | "none";
  shutdownTimeoutMs?: number;
  watchdogIntervalMs?: number;
}

export interface LoadedUserSettings {
  settings: UserSettings;
  warnings: string[];
}

export const loadUserSettings = async (_agentDir: string): Promise<LoadedUserSettings> => {
  throw new Error("not implemented");
};

export const resolveSettings = (_explicit: UserSettings, _file: UserSettings): ResolvedSettings => {
  throw new Error("not implemented");
};
