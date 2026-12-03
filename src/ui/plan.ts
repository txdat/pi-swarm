import { readFile } from "node:fs/promises";

export interface PlanGoal {
  title: string;
  line: string;
}

export interface PlanThread {
  id: string;
  title: string;
  goal: string;
  /** The worker names this outcome groups; the roster decides which of them are members. */
  tasks: string[];
}

export interface PlanView {
  goal: PlanGoal | null;
  threads: PlanThread[];
  /** One summary per worker name. */
  tasks: Record<string, string>;
}

const asText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A `goal` without a non-empty `title` states no goal, so it renders as none; a `line` a writer has
 * not reached yet becomes empty rather than making the document unusable.
 */
const goalOf = (raw: unknown): PlanGoal | null => {
  if (raw === undefined) return null;
  const title = isObject(raw) ? asText(raw.title) : undefined;
  if (title === undefined || title === "") return null;
  return { title, line: asText((raw as Record<string, unknown>).line) ?? "" };
};

/**
 * Read the coordinator's `<swarmDir>/plan.json` view in `agy`'s `swarm_pane` form: `goal` with
 * `title` and `line`, `tasks` mapping a worker name to its summary, and `threads` naming the
 * workers each outcome groups. Absent, unreadable, or malformed input yields `null` so the overlay
 * can fall back to the flat roster instead of failing its draw.
 *
 * A container that is present with the wrong type is a key the writer got wrong, so the whole file
 * is unusable; a key the writer has not reached yet defaults, and one unusable entry or summary is
 * dropped, so a partly written plan still renders the threads it has.
 */
export const parsePlan = (raw: string): PlanView | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;

  const goalRaw = parsed.goal;
  if (goalRaw !== undefined && !isObject(goalRaw)) return null;
  // A present `null` is a wrong type, not an absent key, so only `undefined` defaults.
  const threadsRaw = parsed.threads === undefined ? [] : parsed.threads;
  const tasksRaw = parsed.tasks === undefined ? {} : parsed.tasks;
  if (!Array.isArray(threadsRaw) || !isObject(tasksRaw)) return null;

  const threads: PlanThread[] = [];
  for (const entry of threadsRaw) {
    if (!isObject(entry)) continue;
    const id = asText(entry.id);
    const goal = asText(entry.goal);
    if (id === undefined || goal === undefined || goal === "") continue;
    const names = Array.isArray(entry.tasks) ? entry.tasks : [];
    threads.push({
      id,
      title: asText(entry.title) ?? id,
      goal,
      tasks: names.filter((name): name is string => typeof name === "string"),
    });
  }

  return {
    goal: goalOf(goalRaw),
    threads,
    tasks: Object.fromEntries(
      Object.entries(tasksRaw).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
  };
};

export const readPlan = async (file: string): Promise<PlanView | null> => {
  try {
    return parsePlan(await readFile(file, "utf8"));
  } catch {
    return null;
  }
};
