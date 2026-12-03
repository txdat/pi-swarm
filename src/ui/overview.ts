import path from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import type { BoardPost } from "../board/board-store.ts";
import type { RosterMember } from "../runtime/roster.ts";
import type { PlanView } from "./plan.ts";

/** Everything the panel reads from one swarm; the extension builds it over its bound session. */
export interface SwarmPanelSource {
  title(): string | null;
  members(): readonly RosterMember[];
  posts(limit: number): readonly BoardPost[];
  /** The `<swarmDir>/plan.json` view; read only where the overview draws it. */
  plan(): Promise<PlanView | null>;
  transcriptFile(member: string): string | undefined;
  /**
   * One call per board post and committed roster write. `SwarmPanel` refreshes on each call and
   * unsubscribes by invoking the returned function, so a disposed panel is never redrawn.
   */
  watch?(listener: () => void): () => void;
  baseDir: string;
}

export interface SwarmSnapshot {
  title: string | null;
  plan: PlanView | null;
  members: readonly RosterMember[];
  posts: readonly BoardPost[];
  transcript: readonly string[];
  selected: string | null;
  baseDir: string;
}

export interface RenderOptions {
  hyperlinks: boolean;
}

export interface SnapshotState {
  plan?: PlanView | null;
  transcript?: readonly string[];
  selected?: string | null;
}

export const snapshotOf = (source: SwarmPanelSource, state: SnapshotState = {}): SwarmSnapshot => ({
  title: source.title(),
  plan: state.plan ?? null,
  members: source.members(),
  posts: source.posts(20),
  transcript: state.transcript ?? [],
  selected: state.selected ?? null,
  baseDir: source.baseDir,
});

const count = (members: readonly RosterMember[], state: RosterMember["state"]): number =>
  members.filter((member) => member.role !== "coordinator" && member.state === state).length;

/** The source `Posts` may already be the visible tail; the newest seq still decides the footer. */
const newestSeq = (posts: readonly BoardPost[]): number =>
  posts.reduce((highest, post) => Math.max(highest, post.seq), 0);

export const summaryLine = (snapshot: SwarmSnapshot): string =>
  `swarm · ${snapshot.title ?? "untitled"} · ${count(snapshot.members, "working")} working · ${count(snapshot.members, "waiting")} waiting · #${newestSeq(snapshot.posts)}`;

const flatText = (text: string): string => text.replace(/\s+/g, " ").trim();

export const renderWidget = (snapshot: SwarmSnapshot): string[] => {
  const lines = [summaryLine(snapshot)];
  const newest = snapshot.posts.at(-1);
  lines.push(
    newest === undefined
      ? "no posts yet"
      : `#${newest.seq} ${newest.member}: ${flatText(newest.text).slice(0, 80)}`,
  );
  return lines;
};

const memberLine = (member: RosterMember, selected: string | null, summary?: string): string =>
  `${member.name === selected ? ">" : " "} ${member.name} (${member.role}, ${member.state}, ${member.model ?? "-"})${summary === undefined ? "" : ` — ${summary}`}`;

/** A `Screenshot:` line links its path when the terminal supports OSC 8, else prints it plainly. */
export const formatScreenshotLine = (
  line: string,
  options: RenderOptions,
  baseDir: string,
): string => {
  const match = /^Screenshot:\s*(.*)$/.exec(line);
  if (match === null) return line;
  const [pathPart, ...captionParts] = match[1].split("|");
  const shown = (pathPart ?? "").trim();
  if (shown === "") return line;
  const absolute = path.isAbsolute(shown) ? shown : path.resolve(baseDir, shown);
  const caption = captionParts.join("|").trim();
  const label = caption === "" ? absolute : `${absolute} — ${caption}`;
  return options.hyperlinks ? hyperlink(label, pathToFileURL(absolute).href) : label;
};

const postLines = (post: BoardPost, options: RenderOptions, baseDir: string): string[] => {
  const body = post.text.split("\n").map((line) => formatScreenshotLine(line, options, baseDir));
  return body.map((line, index) =>
    index === 0 ? `#${post.seq} ${post.member} in ${post.channel}: ${line}` : `  ${line}`,
  );
};

/** A summary comes only from the plan's own entries, so a worker named `constructor` borrows none. */
const summaryOf = (plan: PlanView, name: string): string | undefined =>
  Object.hasOwn(plan.tasks, name) ? plan.tasks[name] : undefined;

interface OutcomeGroup {
  title: string;
  goal: string;
  members: RosterMember[];
}

/**
 * A member is one roster row with one selection key, so it is drawn under the first thread that
 * names it and nowhere else; a name the roster does not hold is skipped.
 */
const outcomeGroups = (
  members: readonly RosterMember[],
  plan: PlanView,
): { groups: OutcomeGroup[]; unassigned: RosterMember[] } => {
  const groups: OutcomeGroup[] = [];
  const assigned = new Set<string>();
  for (const thread of plan.threads) {
    const group: OutcomeGroup = { title: thread.title, goal: thread.goal, members: [] };
    groups.push(group);
    for (const name of thread.tasks) {
      if (assigned.has(name)) continue;
      const member = members.find((entry) => entry.name === name);
      if (member === undefined) continue;
      group.members.push(member);
      assigned.add(name);
    }
  }
  return {
    groups,
    unassigned: members.filter((member) => !assigned.has(member.name)),
  };
};

export const renderOverview = (
  snapshot: SwarmSnapshot,
  options: RenderOptions = { hyperlinks: false },
): string[] => {
  const lines: string[] = [`Swarm: ${snapshot.title ?? "untitled"}`];
  const plan = snapshot.plan;
  const goal = plan?.goal ?? null;
  if (goal !== null) {
    lines.push(`Goal: ${goal.title}`);
    if (goal.line !== "") lines.push(`  ${goal.line}`);
  }

  if (plan !== null && plan.threads.length > 0) {
    const { groups, unassigned } = outcomeGroups(snapshot.members, plan);
    for (const group of groups) {
      lines.push(`Outcome: ${group.title} — ${group.goal}`);
      for (const member of group.members) {
        lines.push(memberLine(member, snapshot.selected, summaryOf(plan, member.name)));
      }
    }
    if (unassigned.length > 0) {
      lines.push("Unassigned");
      for (const member of unassigned) {
        lines.push(memberLine(member, snapshot.selected, summaryOf(plan, member.name)));
      }
    }
  } else {
    lines.push("Roster");
    for (const member of snapshot.members) lines.push(memberLine(member, snapshot.selected));
  }

  lines.push("Feed");
  if (snapshot.posts.length === 0) lines.push("  no posts yet");
  else {
    for (const post of snapshot.posts) {
      lines.push(...postLines(post, options, snapshot.baseDir));
    }
  }

  lines.push(`Preview: ${snapshot.selected ?? "-"}`);
  if (snapshot.transcript.length === 0) lines.push("  no transcript yet");
  else {
    for (const line of snapshot.transcript) lines.push(`  ${line}`);
  }
  return lines;
};

const messageText = (content: unknown): string | undefined => {
  if (typeof content === "string") {
    const text = flatText(content);
    return text === "" ? undefined : text;
  }
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter(
      (part): part is { type: "text"; text: string } =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text);
  const text = flatText(parts.join(" "));
  return text === "" ? undefined : text;
};

/** The last `limit` user or assistant text messages from a session file, oldest first. */
export const readTranscript = async (file: string, limit = 5): Promise<string[]> => {
  if (limit <= 0) return [];
  try {
    const entries = SessionManager.open(file).getEntries();
    const lines: string[] = [];
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role !== "user" && message.role !== "assistant") continue;
      const text = messageText(message.content);
      if (text !== undefined) lines.push(`${message.role}: ${text}`);
    }
    return lines.slice(-limit);
  } catch {
    return [];
  }
};
