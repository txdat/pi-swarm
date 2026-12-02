import { SwarmError } from "./errors.ts";

/** The roster's name rule: a lowercase first character, then up to 23 name characters. */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const MAX_NAME_LENGTH = 24;
export const RESERVED_NAMES: readonly string[] = ["all", "coordinator"];

/** Validate one worker name, throwing when it breaks the roster rule. */
export const validateName = (name: string): void => {
  throw new SwarmError(`not implemented: ${name}`);
};

/** Names for a batch of `count` workers: the bare base for one, `-<k>` suffixes otherwise. */
export const expandNames = (base: string, count: number): string[] => {
  throw new SwarmError(`not implemented: ${base} ${count}`);
};

/** Names for a `tasks` batch: always suffixed, one name per task. */
export const taskNames = (base: string, tasks: readonly string[]): string[] => {
  throw new SwarmError(`not implemented: ${base} ${tasks.length}`);
};
