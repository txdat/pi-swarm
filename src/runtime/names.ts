import { SwarmError } from "./errors.ts";

/** The roster's name rule: a lowercase first character, then up to 23 name characters. */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const MAX_NAME_LENGTH = 24;
/** Names no worker may take: `all` is the board's broadcast alias, the rest the coordinator's. */
export const RESERVED_NAMES: readonly string[] = ["all", "coordinator"];
const RESERVED_PREFIX = "coordinator-";

const rule = `a worker name must match ${NAME_PATTERN.source}, at most ${MAX_NAME_LENGTH} characters`;

/**
 * Validate one worker name, throwing when it breaks the roster rule. The 24-character pattern
 * covers a batch's `-<k>` suffix, so callers validate each produced name and never the base alone.
 */
export const validateName = (name: string): void => {
  if (RESERVED_NAMES.includes(name) || name.startsWith(RESERVED_PREFIX)) {
    throw new SwarmError(`worker name "${name}" is reserved`);
  }
  if (!NAME_PATTERN.test(name)) {
    throw new SwarmError(`worker name "${name}" is invalid: ${rule}`);
  }
};

const batch = (base: string, count: number): string[] => {
  const names = Array.from({ length: count }, (_, index) => `${base}-${index + 1}`);
  for (const name of names) {
    try {
      validateName(name);
    } catch {
      throw new SwarmError(`batch "${base}" produces an invalid name "${name}": ${rule}`);
    }
  }
  return names;
};

/** Names for a batch of `count` workers: the bare base for one, `-<k>` suffixes otherwise. */
export const expandNames = (base: string, count: number): string[] => {
  if (!Number.isInteger(count) || count < 1) {
    throw new SwarmError(`worker count for "${base}" must be a positive integer, got ${count}`);
  }
  if (count === 1) {
    validateName(base);
    return [base];
  }
  return batch(base, count);
};

/** Names for a `tasks` batch: always suffixed, one name per task, even for a single task. */
export const taskNames = (base: string, tasks: readonly string[]): string[] => {
  if (tasks.length === 0) {
    throw new SwarmError(`tasks for "${base}" must not be empty`);
  }
  return batch(base, tasks.length);
};
