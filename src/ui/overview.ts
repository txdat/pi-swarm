import { type FileHandle, open, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type FileEntry, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import type { BoardPost } from "../board/board-store.ts";
import type { RosterMember } from "../runtime/roster.ts";
import type { LiveTranscript } from "../runtime/worker-runtime.ts";
import { POINTER, STATE_MARK, STATE_TOKEN } from "./marks.ts";
import type { PlanView } from "./plan.ts";
import { type Paint, PLAIN } from "./style.ts";

/**
 * Where one member's transcript comes from: its live session, whose entries the runtime already
 * holds in memory, or the session file a stopped member left behind. A live source carries no path,
 * so a live member's file cannot be opened at all rather than merely not being opened by
 * convention; `kind` also gives the two cache-key shapes an unambiguous prefix.
 */
export type SwarmTranscript =
  | { kind: "live"; entries: LiveTranscript }
  | { kind: "file"; file: string };

/** Everything the panel reads from one swarm; the extension builds it over its bound session. */
export interface SwarmPanelSource {
  title(): string | null;
  members(): readonly RosterMember[];
  posts(limit: number): readonly BoardPost[];
  /** The `<swarmDir>/plan.json` view; read only where the overview draws it. */
  plan(): Promise<PlanView | null>;
  /** The `plan.json` the cached plan is keyed on; `plan()` stays the reader. */
  planFile: string;
  /** Where one member's transcript comes from, or `undefined` when it has none. */
  transcript(member: string): SwarmTranscript | undefined;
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
  /** The host theme, or `PLAIN` for an unstyled draw; tests compare plain lines. */
  paint?: Paint;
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

/** One line above the editor: the newest post takes the footer status instead of a second line. */
export const renderWidget = (snapshot: SwarmSnapshot): string[] => [summaryLine(snapshot)];

/**
 * The footer status: the newest board line, so the widget and the status never repeat each other.
 * An empty board has no status at all, because an empty string would still draw a footer row.
 */
export const renderStatus = (snapshot: SwarmSnapshot): string | undefined => {
  const newest = snapshot.posts.at(-1);
  if (newest === undefined) return undefined;
  // One line only: the footer clips, and a post's later lines are its details, not its headline.
  const head = flatText(newest.text.split("\n")[0] ?? "");
  return `#${newest.seq} ${newest.member}: ${head}`;
};

/** How many board posts the overlay shows, and how many transcript lines its preview keeps. */
export const FEED_POSTS = 6;
export const PREVIEW_LINES = 3;
/** How many messages the full transcript view keeps; the preview keeps the last `PREVIEW_LINES`. */
export const TRANSCRIPT_MESSAGES = 200;

/** The widest state word plus one column of air, so a member's state column lines up. */
const STATE_WIDTH = 9;

/** The longest name decides the column, capped so one long name cannot crowd out the summary. */
const nameColumn = (members: readonly RosterMember[]): number =>
  members.reduce((width, member) => Math.min(16, Math.max(width, member.name.length)), 0);

/** A model ref's column, capped so one long ref leaves the state column and summary in place. */
const MODEL_WIDTH = 34;
/** A member the host never reported a model for keeps the column rather than shifting the row. */
const NO_MODEL = "-";

/** The longest model ref decides the column; a ref over the cap is elided in its middle. */
const modelColumn = (members: readonly RosterMember[]): number =>
  members.reduce(
    (width, member) => Math.min(MODEL_WIDTH, Math.max(width, (member.model ?? NO_MODEL).length)),
    0,
  );

/**
 * A ref that fits is padded to the column. A longer one keeps a third of its budget from the head
 * and the rest from its tail, because a ref's provider leads it while the version, date, or variant
 * that tells two sibling models apart trails it, so cutting only the tail would print the same text
 * for both. The `…` marks the cut either way.
 */
const fittedModel = (member: RosterMember, width: number): string => {
  const ref = member.model ?? NO_MODEL;
  if (ref.length <= width) return ref.padEnd(width);
  const head = Math.floor(Math.max(0, width - 1) / 3);
  const tail = Math.max(0, width - 1 - head);
  return `${ref.slice(0, head)}…${ref.slice(ref.length - tail)}`;
};

/**
 * One member is one row: the cursor, its state mark, its name, its model, and its state in fixed
 * columns, then the plan's summary for it. Names are ASCII and states are fixed words, so the
 * columns line up; the mark is the only wide glyph and it holds a column of its own.
 *
 * Only the selected row is bold and only its cursor is painted, so the eye lands on the row the keys
 * act on without a highlighted block that would repaint the whole line.
 */
const memberLine = (
  member: RosterMember,
  selected: string | null,
  nameWidth: number,
  modelWidth: number,
  paint: Paint,
  summary?: string,
): string => {
  const isSelected = member.name === selected;
  const cursor = isSelected ? paint.bold(paint.fg("accent", POINTER)) : " ";
  const mark = paint.fg(STATE_TOKEN[member.state], STATE_MARK[member.state]);
  const name = paint.bold(member.name.padEnd(nameWidth));
  const model = paint.fg("dim", fittedModel(member, modelWidth));
  const state = paint.fg("muted", member.state.padEnd(STATE_WIDTH));
  const head = `${cursor} ${mark} ${name} ${model} ${state}`;
  return summary === undefined ? head.trimEnd() : `${head}${summary}`;
};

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

/** At most this many `Screenshot:` lines survive one post, so a picture-heavy post stays compact. */
const SCREENSHOTS_PER_POST = 2;

/**
 * A post is one header line: its prose collapsed to a single line, with any `Screenshot:` line kept
 * as its own indented line so its path stays clickable. A channel other than `main` is tagged.
 */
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
  const prose = body
    .filter((line) => !line.startsWith("Screenshot:"))
    .map((line) => formatScreenshotLine(line, options, baseDir))
    .join(" ");
  const shots = body
    .filter((line) => line.startsWith("Screenshot:"))
    .slice(0, SCREENSHOTS_PER_POST)
    .map((line) => `  ${formatScreenshotLine(line, options, baseDir)}`);
  const seq = paint.fg("dim", `#${post.seq}`);
  const author = paint.fg("accent", post.member);
  const where = post.channel === "main" ? "" : paint.fg("dim", ` #${post.channel}`);
  // A post that is only a screenshot keeps its `#seq` marker and prints the path on the same line.
  if (prose === "") {
    const [first] = shots;
    return first === undefined ? [] : [`${seq} ${author}${where}:${first.trimStart()}`];
  }
  return [`${seq} ${author}${where}: ${prose}`, ...shots];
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
  const paint = options.paint ?? PLAIN;
  const lines: string[] = [
    `${paint.bold(`Swarm: ${snapshot.title ?? "untitled"}`)} ${paint.fg("dim", "·")} ${paint.fg(
      "muted",
      `${count(snapshot.members, "working")} working · ${count(snapshot.members, "waiting")} waiting`,
    )} ${paint.fg("dim", "·")} ${paint.fg("dim", `#${newestSeq(snapshot.posts)}`)}`,
  ];
  const plan = snapshot.plan;
  const goal = plan?.goal ?? null;
  if (goal !== null) {
    const tail = goal.line === "" ? "" : ` ${paint.fg("dim", `— ${goal.line}`)}`;
    lines.push(`${paint.fg("muted", "Goal:")} ${paint.bold(goal.title)}${tail}`);
  }

  const nameWidth = nameColumn(snapshot.members);
  const modelWidth = modelColumn(snapshot.members);
  if (plan !== null && plan.threads.length > 0) {
    const { groups, unassigned } = outcomeGroups(snapshot.members, plan);
    for (const group of groups) {
      lines.push(
        `${paint.fg("muted", "Outcome:")} ${paint.bold(group.title)} ${paint.fg("dim", `— ${group.goal}`)}`,
      );
      for (const member of group.members) {
        lines.push(
          memberLine(
            member,
            snapshot.selected,
            nameWidth,
            modelWidth,
            paint,
            summaryOf(plan, member.name),
          ),
        );
      }
    }
    if (unassigned.length > 0) {
      lines.push(paint.fg("muted", "Unassigned"));
      for (const member of unassigned) {
        lines.push(
          memberLine(
            member,
            snapshot.selected,
            nameWidth,
            modelWidth,
            paint,
            summaryOf(plan, member.name),
          ),
        );
      }
    }
  } else {
    lines.push(paint.fg("muted", "Roster"));
    for (const member of snapshot.members) {
      lines.push(memberLine(member, snapshot.selected, nameWidth, modelWidth, paint));
    }
  }

  // The feed has no heading of its own: `#seq` lines are self-describing, and the row is too costly.
  // One blank row is what keeps the board from reading as part of the roster.
  const feed = snapshot.posts.slice(-FEED_POSTS);
  if (feed.length > 0) lines.push("");
  for (const post of feed) {
    lines.push(...postLines(post, options, snapshot.baseDir, paint));
  }

  if (snapshot.transcript.length > 0) {
    lines.push(`${paint.fg("muted", "Preview:")} ${paint.bold(snapshot.selected ?? "-")}`);
    for (const line of snapshot.transcript.slice(-PREVIEW_LINES)) {
      // The tail reader prefixes the role; painting it keeps the words themselves readable.
      const at = line.indexOf(": ");
      lines.push(
        at < 0 ? `  ${line}` : `  ${paint.fg("dim", line.slice(0, at + 1))} ${line.slice(at + 2)}`,
      );
    }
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

/**
 * The cache key of one session file: its path with the `mtimeMs:size` that says whether it moved. A
 * path that cannot be stat'ed keeps a key of its own, so a missing file is not re-read every tick
 * and one that appears is still read.
 */
export const fileKey = async (file: string): Promise<string> => {
  try {
    const info = await stat(file);
    return `file:${file}:${info.mtimeMs}:${info.size}`;
  } catch {
    return `file:${file}:missing`;
  }
};

/**
 * The cache key of one transcript: the live session's own id and its entry count, or the file's
 * key. Naming the session matters as much as the count, because a member whose dead session reached
 * the same count as its revival holds the same number for a different conversation, and a key of the
 * count alone would keep drawing the dead session's lines. Both members answer from a field, so the
 * key costs no copy of the entries the draw itself may then skip.
 */
export const transcriptKey = async (transcript: SwarmTranscript): Promise<string> =>
  transcript.kind === "live"
    ? `live:${transcript.entries.getSessionId()}:${transcript.entries.getEntryCount()}`
    : fileKey(transcript.file);

/** One message as a `role: text` line, or `undefined` for one the overlay never draws. */
const messageLine = (message: AgentMessage, flat: boolean): string | undefined => {
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  const text = messageText(message.content);
  if (text === undefined) return undefined;
  return `${message.role}: ${flat ? flatText(text) : text}`;
};

/**
 * The newest `limit` messages of `entries`, oldest first. The walk starts at the newest entry and
 * stops as soon as it holds `limit` lines, so a long session costs only the tail it draws.
 */
const messagesOf = (entries: readonly FileEntry[], limit: number, flat: boolean): string[] => {
  const lines: string[] = [];
  for (let index = entries.length - 1; index >= 0 && lines.length < limit; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "message") continue;
    const line = messageLine(entry.message, flat);
    if (line !== undefined) lines.push(line);
  }
  return lines.reverse();
};

/** How much of a session file one tail read takes before it doubles. */
const TAIL_WINDOW = 64 * 1024;

/**
 * The whole lines of one window. A window that does not start at the file's first byte cuts the line
 * it starts in, so that fragment is dropped rather than parsed: it would otherwise turn half a line
 * (and possibly half a multi-byte character) into a message cut short.
 */
const wholeLines = (text: string, atFileStart: boolean): string => {
  if (atFileStart) return text;
  const end = text.indexOf("\n");
  return end < 0 ? "" : text.slice(end + 1);
};

/**
 * The newest `limit` messages of a session file, read from its tail: one `read` of the last window,
 * then the whole lines it holds, parsed by the same parser the session writer's format already has.
 * A window holding fewer than `limit` messages doubles, so one message longer than a window still
 * draws whole; the read stops at `limit` messages or at the file's first byte, so a file holding
 * fewer answers exactly its own messages.
 *
 * Every failure of that bounded read — a file that is gone, a path that opens and then refuses to be
 * read, an I/O error, a close that fails — answers none, because it draws an empty transcript where
 * a rejection would end the tick: the panel's own `#schedule` discards a rejected refresh, and an
 * unhandled rejection there ends the host process. The handle is closed on the way out either way.
 */
const fileTail = async (file: string, limit: number, flat: boolean): Promise<string[]> => {
  let handle: FileHandle | undefined;
  try {
    const opened = await open(file, "r");
    handle = opened;
    const { size } = await opened.stat();
    for (let window = TAIL_WINDOW; ; window *= 2) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.alloc(size - start);
      if (buffer.length > 0) await opened.read(buffer, 0, buffer.length, start);
      const entries = parseSessionEntries(wholeLines(buffer.toString("utf8"), start === 0));
      const lines = messagesOf(entries, limit, flat);
      if (lines.length >= limit || start === 0) return lines;
    }
  } catch {
    return [];
  } finally {
    // A close that fails cannot change what the caller draws, and swallowing it here is what keeps
    // it from replacing an answer this read already reached.
    await handle?.close().catch(() => undefined);
  }
};

/**
 * The newest `limit` messages of one transcript, oldest first, as `role: text`, `flat` collapsing a
 * message's own lines into one. A live member's entries are already in memory, so nothing is opened
 * for it; a stopped member's come from the tail of its session file.
 */
export const transcriptLines = async (
  transcript: SwarmTranscript,
  limit: number,
  flat: boolean,
): Promise<string[]> => {
  if (limit <= 0) return [];
  return transcript.kind === "live"
    ? messagesOf(transcript.entries.getEntries(), limit, flat)
    : fileTail(transcript.file, limit, flat);
};

/**
 * The full transcript view: one header naming the member, then its messages in order. A message's
 * first line follows its `role:` label, and its later lines are indented under it, so a multi-line
 * message reads as one block without repeating the role on every line.
 */
export const renderTranscript = (
  member: string | null,
  /** `undefined` means the panel has not read this member's transcript yet. */
  lines: readonly string[] | undefined,
  paint: Paint = PLAIN,
): string[] => {
  const tail = lines === undefined ? "" : ` ${paint.fg("dim", `· ${lines.length} messages`)}`;
  const header = `${paint.fg("muted", "Transcript:")} ${paint.bold(member ?? "-")}${tail}`;
  if (lines === undefined) return [header, paint.fg("dim", "  loading…")];
  if (lines.length === 0) return [header, paint.fg("dim", "  no messages yet")];
  const body: string[] = [];
  for (const line of lines) {
    const at = line.indexOf(": ");
    const role = at < 0 ? "" : paint.fg("dim", line.slice(0, at + 1));
    const [first = "", ...rest] = (at < 0 ? line : line.slice(at + 2)).split("\n");
    body.push(role === "" ? `  ${first}` : `  ${role} ${first}`);
    for (const part of rest) body.push(`    ${part}`);
  }
  return [header, "", ...body];
};
