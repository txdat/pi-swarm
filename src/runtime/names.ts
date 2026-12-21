export const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const MAX_NAME_LENGTH = 24;
export const MAX_BATCH_WORKERS = 1000;

/** Bound text echoed back in tool/error output so a huge input cannot inflate a tool result. */
export const clipText = (text: string, max = 200): string =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 3))}...`;
export const RESERVED_NAMES: readonly string[] = ["all", "coordinator"];
const RESERVED_PREFIX = "coordinator-";
const MONITOR_NAME = /^monitor(-\d+)?$/;

const rule = `a worker name must match ${NAME_PATTERN.source}, at most ${MAX_NAME_LENGTH} characters`;

export const isMonitorName = (name: string): boolean => MONITOR_NAME.test(name);

export const validateName = (name: string): void => {
  if (RESERVED_NAMES.includes(name) || name.startsWith(RESERVED_PREFIX)) {
    throw new Error(`worker name "${clipText(name)}" is reserved`);
  }
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`worker name "${clipText(name)}" is invalid: ${rule}`);
  }
};

const batch = (base: string, count: number): string[] => {
  const names = Array.from({ length: count }, (_, index) => `${base}-${index + 1}`);
  for (const name of names) {
    try {
      validateName(name);
    } catch {
      throw new Error(
        `batch "${clipText(base)}" produces an invalid name "${clipText(name)}": ${rule}`,
      );
    }
  }
  return names;
};

export const expandNames = (base: string, count: number): string[] => {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(
      `worker count for "${clipText(base)}" must be a positive integer, got ${clipText(String(count))}`,
    );
  }
  if (count > MAX_BATCH_WORKERS) {
    throw new Error(
      `worker count for "${clipText(base)}" is limited to ${MAX_BATCH_WORKERS}, got ${count}`,
    );
  }
  if (count === 1) {
    validateName(base);
    return [base];
  }
  return batch(base, count);
};

export const taskNames = (base: string, tasks: readonly string[]): string[] => {
  if (tasks.length === 0) {
    throw new Error(`tasks for "${clipText(base)}" must not be empty`);
  }
  if (tasks.length > MAX_BATCH_WORKERS) {
    throw new Error(
      `tasks for "${clipText(base)}" is limited to ${MAX_BATCH_WORKERS}, got ${tasks.length}`,
    );
  }
  return batch(base, tasks.length);
};

/** Whether `memberName` belongs to numbered group `<prefix>-<digits>`. */
export const matchesNumberedGroup = (prefix: string, memberName: string): boolean => {
  const leader = `${prefix}-`;
  if (!memberName.startsWith(leader)) return false;
  const suffix = memberName.slice(leader.length);
  return suffix.length > 0 && /^\d+$/.test(suffix);
};

/** Live or persisted members belonging to numbered group `<prefix>-<digits>`. */
export const groupMembers = <T extends { name: string }>(
  members: readonly T[],
  prefix: string,
): T[] => members.filter((member) => matchesNumberedGroup(prefix, member.name));
