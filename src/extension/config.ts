import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { WorkerExtensions as BaseWorkerExtensions } from "../runtime/worker-session.ts";

export type WorkerExtensions = BaseWorkerExtensions | string[];

/** The file a user may write under the agent directory to configure pi-swarm. */
export const USER_CONFIG_FILE = "pi-swarm.json";

/** The user-facing settings a host may pass explicitly or a user may write in the file. */
export interface UserSettings {
  maxLiveWorkers?: number;
  workerExtensions?: WorkerExtensions;
  shutdownTimeoutMs?: number;
  /**
   * How long a worker may stay `waiting` before its session is disposed and it is suspended; in
   * milliseconds, any non-negative integer, where `0` and an absent key both mean never.
   */
  idleTimeoutMs?: number;
  watchdog?: { intervalMs?: number };
}

/** The flat settings the extension runs with, after the file and the host's own values merge. */
export interface ResolvedSettings {
  maxLiveWorkers?: number;
  workerExtensions?: WorkerExtensions;
  shutdownTimeoutMs?: number;
  /** The idle timeout in milliseconds; `0` or absent never suspends a worker. */
  idleTimeoutMs?: number;
  watchdogIntervalMs?: number;
}

/** One user file as loaded: the settings it sets and one warning per value it could not take. */
export interface LoadedUserSettings {
  settings: UserSettings;
  warnings: string[];
}

const TOP_LEVEL_KEYS = new Set([
  "maxLiveWorkers",
  "workerExtensions",
  "shutdownTimeoutMs",
  "idleTimeoutMs",
  "watchdog",
]);
const WATCHDOG_KEYS = new Set(["intervalMs"]);

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const unknownKey = (key: string): string => `${USER_CONFIG_FILE}: ignoring "${key}": unknown key`;

const wrongType = (key: string, expected: string): string =>
  `${USER_CONFIG_FILE}: ignoring "${key}": expected ${expected}`;

/** The `workerExtensions` value the parser does not take, as one message for the whole value. */
const WORKER_EXTENSIONS_EXPECTED = '"load", "none", or an array of non-empty extension paths';

/**
 * One surface's `workerExtensions` value as a resolved setting: a keyword as written, an allowlist
 * as its usable entries, or `undefined` when the value is unusable.
 *
 * One rule covers both surfaces the setting enters — the user's file and a host's explicit value —
 * so every resolved allowlist holds non-empty strings with `~` already expanded, and no reader of
 * the resolved settings sees a path it cannot stat. An entry that is not a non-empty string
 * rejects the whole value rather than trimming the allowlist: the user asked for these extensions,
 * and loading the rest silently would run a worker with extensions they did not list.
 */
const allowlistEntries = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return undefined;
    const trimmed = entry.trim();
    if (trimmed.length === 0) return undefined;
    // Only a leading `~` is expanded, and an expanded path no longer starts with one, so the
    // expansion is idempotent for a value the parser already normalized.
    entries.push(
      trimmed === "~" || trimmed.startsWith("~/")
        ? path.join(homedir(), trimmed.slice(1))
        : trimmed,
    );
  }
  return entries;
};

/** A `workerExtensions` value normalized to what the loader can use, keyword included. */
const workerExtensionsValue = (value: unknown): WorkerExtensions | undefined =>
  typeof value === "string" ? (value as WorkerExtensions) : allowlistEntries(value);

/** One value the file sets, or the warning that keeps it out of the settings. */
const positiveInteger = (
  source: Record<string, unknown>,
  key: string,
  warnings: string[],
  label = key,
): number | undefined => {
  const value = source[key];
  if (value === undefined) return undefined;
  if (isPositiveInteger(value)) return value;
  warnings.push(wrongType(label, "a positive integer"));
  return undefined;
};

/**
 * One value the file may set to any non-negative integer, `0` included. Every other duration
 * rejects `0`, but `0` is how a host or a user spells "never" here, so this key gets a reader of
 * its own instead of a widened `positiveInteger` that would accept `0` for every duration.
 */
const nonNegativeInteger = (
  source: Record<string, unknown>,
  key: string,
  warnings: string[],
  label = key,
): number | undefined => {
  const value = source[key];
  if (value === undefined) return undefined;
  if (isNonNegativeInteger(value)) return value;
  warnings.push(wrongType(label, "a non-negative integer"));
  return undefined;
};

/**
 * Every setting the document sets. One unreadable value costs only itself: the extension has a
 * working default for each, so a typo must not keep the other settings out of the run, and the
 * warning names the key so the user can find it.
 */
const parseSettings = (document: Record<string, unknown>, warnings: string[]): UserSettings => {
  for (const key of Object.keys(document)) {
    if (!TOP_LEVEL_KEYS.has(key)) warnings.push(unknownKey(key));
  }

  const maxLiveWorkers = positiveInteger(document, "maxLiveWorkers", warnings);
  const shutdownTimeoutMs = positiveInteger(document, "shutdownTimeoutMs", warnings);
  const idleTimeoutMs = nonNegativeInteger(document, "idleTimeoutMs", warnings);

  const extensions = document.workerExtensions;
  let workerExtensions: UserSettings["workerExtensions"];
  if (extensions === "load" || extensions === "none") {
    workerExtensions = extensions;
  } else if (extensions !== undefined) {
    workerExtensions = allowlistEntries(extensions);
    if (workerExtensions === undefined) {
      warnings.push(wrongType("workerExtensions", WORKER_EXTENSIONS_EXPECTED));
    }
  }

  let intervalMs: number | undefined;
  const watchdog = document.watchdog;
  if (watchdog !== undefined) {
    if (!isRecord(watchdog)) {
      warnings.push(wrongType("watchdog", "an object"));
    } else {
      for (const key of Object.keys(watchdog)) {
        if (!WATCHDOG_KEYS.has(key)) warnings.push(unknownKey(`watchdog.${key}`));
      }
      const value = positiveInteger(watchdog, "intervalMs", warnings, "watchdog.intervalMs");
      if (value !== undefined) intervalMs = value;
    }
  }

  return {
    ...(maxLiveWorkers === undefined ? {} : { maxLiveWorkers }),
    ...(workerExtensions === undefined ? {} : { workerExtensions }),
    ...(shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(intervalMs === undefined ? {} : { watchdog: { intervalMs } }),
  };
};

/**
 * Read `<agentDir>/pi-swarm.json`. A missing file is the normal case and never warns; a file that
 * cannot be read or parsed is reported and treated as absent, so no user file can keep a host from
 * booting. Never throws for a reason a user file can cause.
 */
export const loadUserSettings = async (agentDir: string): Promise<LoadedUserSettings> => {
  const file = path.join(agentDir, USER_CONFIG_FILE);
  let contents: string;
  try {
    contents = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { settings: {}, warnings: [] };
    return {
      settings: {},
      warnings: [`${USER_CONFIG_FILE}: could not be read (${detail(error)})`],
    };
  }

  let document: unknown;
  try {
    document = JSON.parse(contents);
  } catch (error) {
    return {
      settings: {},
      warnings: [`${USER_CONFIG_FILE}: is not valid JSON (${detail(error)})`],
    };
  }
  if (!isRecord(document)) {
    return { settings: {}, warnings: [`${USER_CONFIG_FILE}: expected a JSON object`] };
  }

  const warnings: string[] = [];
  return { settings: parseSettings(document, warnings), warnings };
};

/**
 * The settings one host runs with. A value the host passed explicitly wins over the user's file
 * field by field, and an absent field keeps its built-in default; the SDK seams a file can never
 * carry, such as the model runtime, stay with the host.
 */
export const resolveSettings = (explicit: UserSettings, file: UserSettings): ResolvedSettings => {
  const maxLiveWorkers = explicit.maxLiveWorkers ?? file.maxLiveWorkers;
  const workerExtensions =
    workerExtensionsValue(explicit.workerExtensions) ?? file.workerExtensions;
  const shutdownTimeoutMs = explicit.shutdownTimeoutMs ?? file.shutdownTimeoutMs;
  const idleTimeoutMs = explicit.idleTimeoutMs ?? file.idleTimeoutMs;
  const watchdogIntervalMs = explicit.watchdog?.intervalMs ?? file.watchdog?.intervalMs;
  return {
    ...(maxLiveWorkers === undefined ? {} : { maxLiveWorkers }),
    ...(workerExtensions === undefined ? {} : { workerExtensions }),
    ...(shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(watchdogIntervalMs === undefined ? {} : { watchdogIntervalMs }),
  };
};
