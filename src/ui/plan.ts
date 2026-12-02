import { readFile } from "node:fs/promises";

export interface PlanThread {
  id: string;
  title: string;
  outcome: string;
}

export interface PlanTask {
  id: string;
  title: string;
  thread: string;
  assignee: string;
}

export interface PlanView {
  goal: string | null;
  threads: PlanThread[];
  tasks: PlanTask[];
}

const asText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Read the coordinator's `<swarmDir>/plan.json` view. Absent, unreadable, or malformed input
 * yields `null` so the overlay can fall back to the flat roster instead of failing its draw;
 * entries missing a required string are dropped so a partly written plan still renders.
 */
export const parsePlan = (raw: string): PlanView | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;

  const threadsRaw = parsed.threads ?? [];
  const tasksRaw = parsed.tasks ?? [];
  if (!Array.isArray(threadsRaw) || !Array.isArray(tasksRaw)) return null;

  const threads: PlanThread[] = [];
  for (const entry of threadsRaw) {
    if (!isObject(entry)) continue;
    const id = asText(entry.id);
    const outcome = asText(entry.outcome);
    if (id === undefined || outcome === undefined) continue;
    threads.push({ id, title: asText(entry.title) ?? id, outcome });
  }

  const tasks: PlanTask[] = [];
  for (const entry of tasksRaw) {
    if (!isObject(entry)) continue;
    const id = asText(entry.id);
    const thread = asText(entry.thread);
    const assignee = asText(entry.assignee);
    if (id === undefined || thread === undefined || assignee === undefined) continue;
    tasks.push({ id, title: asText(entry.title) ?? id, thread, assignee });
  }

  return { goal: asText(parsed.goal) ?? null, threads, tasks };
};

export const readPlan = async (file: string): Promise<PlanView | null> => {
  try {
    return parsePlan(await readFile(file, "utf8"));
  } catch {
    return null;
  }
};
