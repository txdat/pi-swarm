import { stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hyperlink } from "@earendil-works/pi-tui";
import { type BoardPost, formatPostLine } from "../board/board-store.ts";
import type { RosterMember, RosterState } from "../runtime/roster.ts";
import type { LiveTranscript, SessionListener, Unsubscribe } from "../runtime/worker-runtime.ts";
import type { PlanView } from "./plan.ts";

export type Token = "accent" | "muted" | "dim" | "success" | "warning" | "error" | "text";

export interface Paint {
  fg(token: Token, text: string): string;
  bold(text: string): string;
}

export const PLAIN: Paint = {
  fg: (_token: string, text: string) => text,
  bold: (text: string) => text,
};

/**
 * Single-cell text glyphs: no emoji-presentation codepoints (U+FE0F and friends), so every terminal
 * draws the same width-1 mark instead of falling back to a narrow text glyph that reads as a cursor.
 */
export const STATE_MARK: Readonly<Record<RosterState, string>> = {
  spawning: "◌",
  working: "●",
  waiting: "○",
  stopped: "■",
  killed: "✗",
};

export const STATE_TOKEN: Readonly<Record<RosterState, Token>> = {
  spawning: "muted",
  working: "accent",
  waiting: "muted",
  stopped: "dim",
  killed: "error",
};

export interface SwarmPanelSource {
  title(): string | null;
  members(): readonly RosterMember[];
  posts(limit: number): readonly BoardPost[];
  plan(): Promise<PlanView | null>;
  planFile: string;
  watch?(listener: () => void): () => void;
  baseDir: string;
  /** Read-only copy of a live worker's conversation; `undefined` unless the member is live. */
  transcript(name: string): LiveTranscript | undefined;
  /** The live worker's session id, without copying its conversation; `undefined` unless live. */
  liveSessionId(name: string): string | undefined;
  /** Subscribes to a live worker's session events; `undefined` unless the member is live. */
  observe(name: string, listener: SessionListener): Unsubscribe | undefined;
  /** The member's saved session file, live or not. */
  sessionFile(name: string): string | undefined;
}

/** What a transcript view reads from the swarm. */
export type TranscriptSource = Pick<
  SwarmPanelSource,
  "members" | "baseDir" | "transcript" | "liveSessionId" | "observe" | "sessionFile"
>;

export interface SwarmSnapshot {
  title: string | null;
  plan: PlanView | null;
  members: readonly RosterMember[];
  posts: readonly BoardPost[];
  baseDir: string;
}

export interface RenderOptions {
  hyperlinks: boolean;
  paint?: Paint;
  /** The member whose row carries the selection cursor. */
  selected?: string;
  /** Draw the Sierpinski π banner alongside the header when the viewport has room. */
  banner?: boolean;
}

export const SWARM_BANNER: readonly string[] = [
  "               π",
  "              π π",
  "             π   π",
  "            π π π π",
  "           π       π",
  "          π π     π π",
  "         π   π   π   π",
  "        π π π π π π π π",
  "       π               π",
  "      π π             π π",
  "     π   π           π   π",
  "    π π π π         π π π π",
  "   π       π       π       π",
  "  π π     π π     π π     π π",
  " π   π   π   π   π   π   π   π",
  "π π π π π π π π π π π π π π π π",
];
export const BANNER_MIN_WIDTH = 72;
export const BANNER_MIN_ROWS = 28;

const BANNER_WIDTH = Math.max(...SWARM_BANNER.map((line) => line.length));
const BANNER_GAP = "   ";
const BANNER_TITLE_ROW = 6;
const BANNER_GOAL_ROW = 7;

const paintBannerLine = (line: string, index: number, paint: Paint): string =>
  paint.fg(index < SWARM_BANNER.length / 2 ? "accent" : "muted", line);

/** A member row of the overview and the line it is drawn on. */
export interface OverviewRow {
  name: string;
  line: number;
}

export interface OverviewLayout {
  lines: string[];
  /** Every member row in the order the overview draws them. */
  rows: OverviewRow[];
}

/** The coordinator has no transcript of its own and a spawning member has no session yet. */
export const isSelectable = (member: RosterMember): boolean =>
  member.name !== "coordinator" && member.state !== "spawning";

/** Names of the members `↑`/`↓` can land on, in the order the overview draws them. */
export const selectableNames = (
  layout: OverviewLayout,
  members: readonly RosterMember[],
): string[] =>
  layout.rows
    .map((row) => row.name)
    .filter((name) => {
      const found = members.find((member) => member.name === name);
      return found !== undefined && isSelectable(found);
    });

export interface SnapshotState {
  plan?: PlanView | null;
}

export const FEED_POSTS = 6;

const STATE_WIDTH = 9;
const MODEL_WIDTH = 34;
const NO_MODEL = "-";
const SCREENSHOTS_PER_POST = 2;

export const snapshotOf = (source: SwarmPanelSource, state: SnapshotState = {}): SwarmSnapshot => ({
  title: source.title(),
  plan: state.plan ?? null,
  members: source.members(),
  posts: source.posts(20),
  baseDir: source.baseDir,
});

const count = (members: readonly RosterMember[], state: RosterState): number =>
  members.filter((member) => member.name !== "coordinator" && member.state === state).length;

const newestSeq = (posts: readonly BoardPost[]): number =>
  posts.reduce((highest, post) => Math.max(highest, post.seq), 0);

const flatText = (text: string): string => text.replace(/\s+/g, " ").trim();

export const summaryLine = (snapshot: SwarmSnapshot): string =>
  `swarm · ${snapshot.title ?? "untitled"} · ${count(snapshot.members, "working")} working · ${count(snapshot.members, "waiting")} waiting · #${newestSeq(snapshot.posts)}`;

export const renderWidget = (snapshot: SwarmSnapshot): string[] => [summaryLine(snapshot)];

export const renderStatus = (snapshot: SwarmSnapshot): string | undefined => {
  const newest = snapshot.posts.at(-1);
  if (newest === undefined) return undefined;
  const head = flatText(newest.text.split("\n")[0] ?? "");
  return formatPostLine({ seq: newest.seq, member: newest.member, text: head });
};

const nameColumn = (members: readonly RosterMember[]): number =>
  members.reduce((width, member) => Math.min(16, Math.max(width, member.name.length)), 0);

const modelColumn = (members: readonly RosterMember[]): number =>
  members.reduce(
    (width, member) => Math.min(MODEL_WIDTH, Math.max(width, (member.model ?? NO_MODEL).length)),
    0,
  );

const fittedModel = (member: RosterMember, width: number): string => {
  const ref = member.model ?? NO_MODEL;
  if (ref.length <= width) return ref.padEnd(width);
  const head = Math.floor(Math.max(0, width - 1) / 3);
  const tail = Math.max(0, width - 1 - head);
  return `${ref.slice(0, head)}…${ref.slice(ref.length - tail)}`;
};

const memberLine = (
  member: RosterMember,
  nameWidth: number,
  modelWidth: number,
  paint: Paint,
  selected: boolean,
  summary?: string,
): string => {
  const mark = paint.fg(STATE_TOKEN[member.state], STATE_MARK[member.state]);
  const name = paint.bold(member.name.padEnd(nameWidth));
  const model = paint.fg("dim", fittedModel(member, modelWidth));
  const state = paint.fg("muted", member.state.padEnd(STATE_WIDTH));
  const cursor = selected ? `${paint.fg("accent", paint.bold("▸"))} ` : "  ";
  const head = `${cursor}${mark} ${name} ${model} ${state}`;
  return summary === undefined ? head.trimEnd() : `${head}${summary}`;
};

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

const postLines = (
  post: BoardPost,
  options: RenderOptions,
  baseDir: string,
  paint: Paint,
): string[] => {
  const body = post.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const prose = body.filter((line) => !line.startsWith("Screenshot:")).join(" ");
  const shots = body
    .filter((line) => line.startsWith("Screenshot:"))
    .slice(0, SCREENSHOTS_PER_POST)
    .map((line) => `  ${formatScreenshotLine(line, options, baseDir)}`);
  const seq = paint.fg("dim", `#${post.seq}`);
  const author = paint.fg("accent", post.member);
  if (prose === "") {
    const [first] = shots;
    return first === undefined ? [] : [`${seq} ${author}:${first.trimStart()}`];
  }
  return [`${seq} ${author}: ${prose}`, ...shots];
};

const summaryOf = (plan: PlanView, name: string): string | undefined =>
  Object.hasOwn(plan.tasks, name) ? plan.tasks[name] : undefined;

interface OutcomeGroup {
  title: string;
  goal: string;
  members: RosterMember[];
}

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

export const layoutOverview = (
  snapshot: SwarmSnapshot,
  options: RenderOptions = { hyperlinks: false },
): OverviewLayout => {
  const paint = options.paint ?? PLAIN;
  const titleLine = `${paint.bold(`Swarm: ${snapshot.title ?? "untitled"}`)} ${paint.fg("dim", "·")} ${paint.fg(
    "muted",
    `${count(snapshot.members, "working")} working · ${count(snapshot.members, "waiting")} waiting`,
  )} ${paint.fg("dim", "·")} ${paint.fg("dim", `#${newestSeq(snapshot.posts)}`)}`;
  const plan = snapshot.plan;
  const goal = plan?.goal ?? null;
  const goalLine =
    goal === null
      ? undefined
      : `${paint.fg("muted", "Goal:")} ${paint.bold(goal.title)}${
          goal.line === "" ? "" : ` ${paint.fg("dim", `— ${goal.line}`)}`
        }`;
  const lines: string[] = [];
  if (options.banner === true) {
    for (let index = 0; index < SWARM_BANNER.length; index += 1) {
      const raw = SWARM_BANNER[index] ?? "";
      const art = paintBannerLine(raw, index, paint);
      const right =
        index === BANNER_TITLE_ROW ? titleLine : index === BANNER_GOAL_ROW ? goalLine : undefined;
      if (right === undefined) {
        lines.push(art);
      } else {
        const pad = " ".repeat(Math.max(0, BANNER_WIDTH - raw.length));
        lines.push(`${art}${pad}${BANNER_GAP}${right}`);
      }
    }
    lines.push("");
  } else {
    lines.push(titleLine);
    if (goalLine !== undefined) lines.push(goalLine);
  }
  const rows: OverviewRow[] = [];

  const nameWidth = nameColumn(snapshot.members);
  const modelWidth = modelColumn(snapshot.members);
  const pushMember = (member: RosterMember, summary?: string): void => {
    rows.push({ name: member.name, line: lines.length });
    lines.push(
      memberLine(member, nameWidth, modelWidth, paint, options.selected === member.name, summary),
    );
  };
  if (plan !== null && plan.threads.length > 0) {
    const { groups, unassigned } = outcomeGroups(snapshot.members, plan);
    for (const group of groups) {
      lines.push(
        `${paint.fg("muted", "Outcome:")} ${paint.bold(group.title)} ${paint.fg("dim", `— ${group.goal}`)}`,
      );
      for (const member of group.members) pushMember(member, summaryOf(plan, member.name));
    }
    if (unassigned.length > 0) {
      lines.push(paint.fg("muted", "Unassigned"));
      for (const member of unassigned) pushMember(member, summaryOf(plan, member.name));
    }
  } else {
    lines.push(paint.fg("muted", "Roster"));
    for (const member of snapshot.members) pushMember(member);
  }

  const feed = snapshot.posts.slice(-FEED_POSTS);
  if (feed.length > 0) lines.push("");
  for (const post of feed) {
    lines.push(...postLines(post, options, snapshot.baseDir, paint));
  }
  return { lines, rows };
};

/** Cache key for `<swarmDir>/plan.json`: `<path>:<mtimeMs>:<size>` or `missing`. */
export const fileKey = async (file: string): Promise<string> => {
  try {
    const info = await stat(file);
    return `file:${file}:${info.mtimeMs}:${info.size}`;
  } catch {
    return `file:${file}:missing`;
  }
};
