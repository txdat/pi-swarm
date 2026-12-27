import { readFileSync } from "node:fs";
import {
  appendFile,
  type FileHandle,
  mkdir,
  open as openFile,
  readFile,
  truncate,
} from "node:fs/promises";
import path from "node:path";
import {
  clipText,
  isMonitorName,
  MAX_NAME_LENGTH,
  matchesNumberedGroup,
} from "../runtime/names.ts";
import type { WorkspaceMode } from "../workspace/workspace-manager.ts";

/**
 * The states a board row reports: the roster's own set, so the board's table and
 * `swarm({ action: "status" })`'s cannot disagree about a member. `killed` stays in the union but
 * never in a row, because both tables omit that state from their rows and only count it.
 */
export type MemberState = "spawning" | "working" | "waiting" | "stopped" | "killed";

export interface MemberWorkspace {
  mode: WorkspaceMode;
  path: string;
}

export interface BoardMember {
  name: string;
  state: MemberState;
  model: string | null;
  workspace: MemberWorkspace;
  /** The member that spawned this one, `null` for the coordinator. */
  spawner: string | null;
  /** How many spawns below the coordinator this member sits. */
  depth: number;
  /** On a reused name: posts at or below this seq were its predecessor's. */
  spawnSeq?: number;
}

export interface BoardPost {
  seq: number;
  ts: string;
  member: string;
  text: string;
  mentions: string[];
  /** On a stub only: the length of the text its note holds, so delivery decides without the file. */
  noteChars?: number;
  /**
   * The whole text of a post moved to a note, set only on the copy `expandForDelivery` hands its
   * addressee; never stored on the board.
   */
  body?: string;
}

export interface PostReceipt {
  seq: number;
  mentions: string[];
  warnings: string[];
}

export interface RosterRow extends BoardMember, MemberBoardState {
  /** Epoch ms of the last live session activity, set in memory for status display only. */
  lastActivityAt?: number;
}

export interface MemberBoardState {
  parkedOn: number | null;
  parkedMode: "mentions" | "anything" | null;
  readSeq: number;
  lastPostSeq: number;
  lastPostTs: string | null;
}

export interface MemberTable {
  members: RosterRow[];
  killedCount: number;
}

function projectMember(member: BoardMember, state: MemberBoardState): RosterRow {
  const inherited = state.lastPostSeq <= (member.spawnSeq ?? 0);
  return {
    name: member.name,
    state: member.state,
    model: member.model,
    workspace: { ...member.workspace },
    spawner: member.spawner,
    depth: member.depth,
    parkedOn: state.parkedOn,
    parkedMode: state.parkedMode,
    readSeq: state.readSeq,
    lastPostSeq: inherited ? 0 : state.lastPostSeq,
    lastPostTs: inherited ? null : state.lastPostTs,
  };
}

export function memberTable(
  members: readonly BoardMember[],
  state: (name: string) => MemberBoardState,
): MemberTable {
  return {
    members: members
      .filter((member) => member.state !== "killed")
      .map((member) => projectMember(member, state(member.name))),
    killedCount: members.filter((member) => member.state === "killed").length,
  };
}

interface MemberCounters {
  readSeq: number;
  lastPostSeq: number;
}

export type WaitResult =
  | { status: "unread"; head: number; posts: BoardPost[]; omitted?: number }
  | {
      status: "parked";
      since: number;
      mentionsOnly: boolean;
      from?: readonly string[];
      note?: string;
    };

export interface PostInput {
  member: string;
  text: string;
  /** Replaces the names parsed from `text` as the post's mentions. */
  mentions?: readonly string[];
  /** `false` keeps over-limit text on the board itself (spawn briefs); otherwise it moves to a note. */
  offload?: boolean;
  /** Optional gate evaluated at commit: a returned reason rejects the post without writing it. */
  allowed?: () => string | undefined;
}

export interface ReadBoardInput {
  member: string;
  since?: number;
  limit?: number;
  seqs?: number[];
  /** Return only posts addressing `member` (mentions or `[done]` results from its workers). */
  addressedOnly?: boolean;
}

interface WaitInput {
  member: string;
  /** Floored at the member's read cursor, which is also the default. */
  since?: number;
  mentionsOnly?: boolean;
  /** Restrict wakes to posts from these members; defaults `mentionsOnly` to `false` when set. */
  from?: readonly string[];
  /** Internal tool path: never let a later `since` hide an unread waking post. */
  scanFromCursor?: boolean;
}

export interface BoardStoreOptions {
  swarmDir: string;
  members: () => readonly BoardMember[];
  onWake?: (member: string, posts: BoardPost[], mentionsOnly?: boolean, omitted?: number) => void;
  onCommit?: (post: BoardPost) => void;
  onWarn?: (warning: string) => void;
}

export const MAX_POST_CHARS = 2000;
export const MAX_WAIT_POSTS = 25;
/** The longest note delivered inline to an addressee, and the most such text per delivery. */
export const MAX_DELIVERED_POST_CHARS = 10_000;
export const MAX_DELIVERED_TOTAL_CHARS = 20_000;
/** A char count as prompts and tool descriptions print it, e.g. `2,000`. */
export const formatChars = (chars: number): string => chars.toLocaleString("en-US");
export const MAX_READ_POSTS = 100;
export const MAX_WARNING_LINES = 8;
export const MAX_WARNING_CHARS = 300;
const MAX_STUB_MENTIONS = 8;
const MAX_STORED_UNRESOLVED_MENTIONS = MAX_STUB_MENTIONS;
const TRUNCATED_MARKER = "...[truncated]";
const DEFAULT_SINCE_LIMIT = 50;
const DEFAULT_TAIL_LIMIT = 20;
const DONE_PREFIX = /^\[done\](?:\s|$)/;

/** Whether a post starts with `[done]` (a worker's completion signal). */
export const isDonePost = (text: string): boolean => DONE_PREFIX.test(text.trim());
const COORDINATOR = "coordinator";
const MENTION = /(?<![A-Za-z0-9_.%+\\/@-])@([a-z0-9][a-z0-9_-]*)/g;
/** An abbreviated or full git hash, as in `test @e715b2d`; at least one digit keeps words out. */
const GIT_HASH = /^(?=[a-f]*\d)[0-9a-f]{7,40}$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

function tailCount(limit: number): number {
  if (Number.isNaN(limit)) return Number.POSITIVE_INFINITY;
  const count = Math.trunc(limit);
  return count >= 1 ? count : Number.POSITIVE_INFINITY;
}

function windowCount(limit: number): number {
  const bounded = Math.max(limit, 0);
  return Number.isNaN(bounded) ? 0 : Math.trunc(bounded);
}

/**
 * Strip fenced code blocks and inline backtick spans so code examples never trigger mentions.
 * Replaces stripped runs with a non-whitespace placeholder so adjacent tokens like `` `master`@sha ``
 * do not become word-leading mentions.
 */
function stripCode(text: string): string {
  const kept: string[] = [];
  let fence: { char: string; len: number } | undefined;
  for (const line of text.split("\n")) {
    const open = FENCE.exec(line);
    if (fence !== undefined) {
      // A closing fence carries no info string: "```ts" inside a block is content, not its end.
      if (
        open !== null &&
        open[1][0] === fence.char &&
        open[1].length >= fence.len &&
        line.slice(open[0].length).trim() === ""
      ) {
        fence = undefined;
        kept.push("_");
      }
      continue;
    }
    if (open !== null && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
      fence = { char: open[1][0], len: open[1].length };
      continue;
    }
    kept.push(line.replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, "_"));
  }
  if (fence !== undefined) kept.push("_");
  return kept.join("\n");
}

function addressedNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of stripCode(text).matchAll(MENTION)) {
    // A valid member name or numbered-group prefix is at most MAX_NAME_LENGTH chars.
    if (match[1].length <= MAX_NAME_LENGTH) names.add(match[1]);
  }
  return [...names];
}

/** Whether `@token` addresses `memberName` (exact match or numbered group `<token>-<digits>`). */
export function matchesMentionToken(token: string, memberName: string): boolean {
  return memberName === token || matchesNumberedGroup(token, memberName);
}

/**
 * Mentions kept on the stored post: every token that can wake a live member, plus a bounded tail
 * of the rest. Warnings are computed from the full list; unknown tokens cannot route later.
 */
const storedMentions = (mentions: readonly string[], members: readonly BoardMember[]): string[] => {
  const routable: string[] = [];
  const extra: string[] = [];
  for (const token of mentions) {
    if (
      token === "all" ||
      members.some((member) => member.state !== "killed" && matchesMentionToken(token, member.name))
    ) {
      routable.push(token);
    } else if (extra.length < MAX_STORED_UNRESOLVED_MENTIONS) {
      extra.push(token);
    }
  }
  return [...routable, ...extra];
};

interface ParkSubscription {
  since: number;
  mentionsOnly: boolean;
  from?: ReadonlySet<string>;
}

interface PendingPost {
  member: string;
  text: string;
  mentions: string[];
  /** Over the cap: the text goes to `notes/<seq>.md` and the board keeps a `read <path>` stub. */
  offload: boolean;
  allowed?: () => string | undefined;
  resolve: (receipt: PostReceipt) => void;
  reject: (error: unknown) => void;
}

export const detail = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Bound a list of warning strings for tool/result output. */
export const capWarnings = (warnings: readonly string[]): string[] => {
  const shown = warnings
    .slice(0, MAX_WARNING_LINES)
    .map((warning) => clipText(warning, MAX_WARNING_CHARS));
  const more = warnings.length - shown.length;
  if (more > 0) shown.push(`… and ${more} more warning${more === 1 ? "" : "s"}`);
  return shown;
};

const clampText = (text: string): string =>
  text.length > MAX_POST_CHARS
    ? `${text.slice(0, MAX_POST_CHARS - TRUNCATED_MARKER.length)}${TRUNCATED_MARKER}`
    : text;

/**
 * The board text standing in for a post moved to a note: who should read it, then the path. Keeps a
 * leading `[done]` so the watchdog still sees the coordinator's done post.
 */
const noteStub = (text: string, mentions: readonly string[], file: string): string => {
  const done = DONE_PREFIX.test(text.trim());
  const shown = mentions
    .slice(0, MAX_STUB_MENTIONS)
    .map((name) => `@${name}`)
    .join(" ");
  const more = mentions.length - Math.min(mentions.length, MAX_STUB_MENTIONS);
  const to =
    mentions.length > 0
      ? `${shown}${more > 0 ? ` … (+${more} more)` : ""}`
      : done
        ? ""
        : "(no addressee)";
  return [done ? "[done]" : "", to, `read ${file}`].filter((part) => part !== "").join(" ");
};

/**
 * One rendered post. The text is clamped here so an untruncated brief cannot re-expand; a note's
 * `body` was already bounded by `expandForDelivery`.
 */
export const formatPostLine = (post: Pick<BoardPost, "seq" | "member" | "text" | "body">): string =>
  `#${post.seq} ${post.member}: ${post.body ?? clampText(post.text)}`;

/** A note's whole text, or `undefined` when it is missing, unreadable, or not `chars` long. */
const readNote = (file: string, chars: number): string | undefined => {
  try {
    const text = readFileSync(file, "utf8");
    return text.length === chars ? text : undefined;
  } catch {
    return undefined;
  }
};

export const formatOmittedNotice = (omitted: number, earliestSeq: number): string =>
  `(${omitted} older matching posts omitted; use read_board with since < ${earliestSeq} if needed)`;

/**
 * A wake message: the newest `MAX_WAIT_POSTS` posts, with a notice counting the rest. `expand`
 * renders the kept posts' notes inline; the returned `posts` stay the stored ones.
 */
export const formatWake = (
  posts: readonly BoardPost[],
  omitted = 0,
  expand?: (kept: readonly BoardPost[]) => readonly BoardPost[],
): { content: string; posts: BoardPost[] } => {
  const kept = posts.slice(-MAX_WAIT_POSTS);
  const dropped = omitted + posts.length - kept.length;
  const hint =
    dropped > 0 && kept.length > 0 ? `${formatOmittedNotice(dropped, kept[0].seq)}\n` : "";
  const shown = expand?.(kept) ?? kept;
  return { content: `${hint}${shown.map((post) => formatPostLine(post)).join("\n")}`, posts: kept };
};

const leadingJsonObject = (line: string): { json: string; hasTail: boolean } | undefined => {
  const start = line.search(/\S/);
  if (start < 0 || line[start] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < line.length; index += 1) {
    const ch = line[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { json: line.slice(start, index + 1), hasTail: index + 1 < line.length };
      }
    }
  }
  return undefined;
};

const toBoardPost = (raw: Partial<BoardPost> & { seq: number }): BoardPost => ({
  seq: raw.seq,
  ts: String(raw.ts ?? ""),
  member: String(raw.member ?? ""),
  text: String(raw.text ?? ""),
  mentions: Array.isArray(raw.mentions) ? raw.mentions.map(String) : [],
  ...(typeof raw.noteChars === "number" ? { noteChars: raw.noteChars } : {}),
});

/**
 * Flat append-only shared board and unified reactive wake router for one swarm session.
 */
export class BoardStore {
  private readonly boardFile: string;
  private readonly notesDir: string;
  private readonly members: () => readonly BoardMember[];
  private readonly onWake: BoardStoreOptions["onWake"];
  private readonly onCommit: ((post: BoardPost) => void) | undefined;
  private readonly onWarn: ((warning: string) => void) | undefined;

  #posts: BoardPost[] = [];
  #nextSeq = 1;
  #appendHandle: FileHandle | undefined;
  /** Bytes of `board.jsonl` that hold committed posts, as seen through `#appendHandle`. */
  #committedBytes = 0;
  /** Set once a failed batch could not be removed; every later batch is refused with it. */
  #appendFailure: Error | undefined;
  #queue: Promise<void> = Promise.resolve();
  #pendingWrites: PendingPost[] = [];
  #flushScheduled = false;
  #readSeq = new Map<string, number>();
  /** Delivered seqs above the cursor while an older mention keeps the cursor behind them. */
  #delivered = new Map<string, Set<number>>();
  #lastPostSeq = new Map<string, number>();
  #lastPostTs = new Map<string, string>();
  #waits = new Map<string, ParkSubscription>();
  #closed = false;

  private constructor(options: BoardStoreOptions) {
    this.boardFile = path.join(options.swarmDir, "board.jsonl");
    this.notesDir = path.resolve(options.swarmDir, "notes");
    this.members = options.members;
    this.onWake = options.onWake;
    this.onCommit = options.onCommit;
    this.onWarn = options.onWarn;
  }

  static async open(options: BoardStoreOptions): Promise<BoardStore> {
    const store = new BoardStore(options);
    await store.#load();
    return store;
  }

  head(): number {
    return this.#posts.at(-1)?.seq ?? 0;
  }

  postMessage(input: PostInput): Promise<PostReceipt> {
    if (this.#closed) return Promise.reject(new Error("the board is closed"));
    const offload = input.offload !== false && input.text.length > MAX_POST_CHARS;
    const members = this.#lazyMembers();
    // A hash that names no member is a commit reference, not a mistyped mention.
    const mentions =
      input.mentions !== undefined
        ? [...new Set(input.mentions.map(String))]
        : addressedNames(input.text).filter(
            (name) =>
              name !== input.member &&
              (!GIT_HASH.test(name) ||
                members().some((member) => matchesMentionToken(name, member.name))),
          );
    return new Promise<PostReceipt>((resolve, reject) => {
      this.#pendingWrites.push({
        member: input.member,
        text: input.text,
        mentions,
        offload,
        ...(input.allowed === undefined ? {} : { allowed: input.allowed }),
        resolve,
        reject,
      });
      if (!this.#flushScheduled) {
        this.#flushScheduled = true;
        this.#queue = this.#queue.then(() => this.#flushBatch());
      }
    });
  }

  readPosts(
    input: ReadBoardInput,
    /** `false` when the caller expands notes before marking the returned seqs delivered. */
    markReturned = true,
  ): {
    kind: "posts";
    head: number;
    cursor: number | null;
    posts: BoardPost[];
    notice?: string;
  } {
    let posts: BoardPost[];
    let notice: string | undefined;
    const capped = `capped at ${MAX_READ_POSTS} posts`;
    const members = this.#lazyMembers();
    const addressedOnly = input.addressedOnly === true;
    const matchesRead = (post: BoardPost): boolean =>
      !addressedOnly || this.#addresses(input.member, post, members);
    if (input.seqs !== undefined) {
      const wanted = [...new Set(input.seqs)].sort((left, right) => left - right);
      posts = [];
      let omitted = 0;
      for (const seq of wanted) {
        const index = this.#firstIndexAfter(seq - 1);
        if (index >= this.#posts.length) break;
        const post = this.#posts[index];
        if (post.seq !== seq || !matchesRead(post)) continue;
        if (posts.length < MAX_READ_POSTS) posts.push(post);
        else omitted += 1;
      }
      if (omitted > 0) notice = `(${capped}; ${omitted} requested posts omitted)`;
    } else if (input.since !== undefined) {
      const requested = windowCount(input.limit ?? DEFAULT_SINCE_LIMIT);
      const limit = Math.min(requested, MAX_READ_POSTS);
      const start = this.#firstIndexAfter(input.since);
      if (limit === 0) {
        posts = [];
      } else if (!addressedOnly) {
        posts = this.#posts.slice(start, start + limit);
        const more = this.#posts.length - start - posts.length;
        if (requested > MAX_READ_POSTS && more > 0) {
          notice = `(${capped}; ${more} more, page with since=${posts.at(-1)?.seq})`;
        }
      } else {
        posts = [];
        let more = 0;
        const needMore = requested > MAX_READ_POSTS;
        for (let index = start; index < this.#posts.length; index += 1) {
          const post = this.#posts[index];
          if (!matchesRead(post)) continue;
          if (posts.length < limit) {
            posts.push(post);
            if (!needMore && posts.length === limit) break;
          } else {
            more += 1;
          }
        }
        if (needMore && more > 0) {
          notice = `(${capped}; ${more} more, page with since=${posts.at(-1)?.seq})`;
        }
      }
    } else {
      const limit = input.limit ?? DEFAULT_TAIL_LIMIT;
      if (limit <= 0) posts = [];
      else {
        const requested = tailCount(limit);
        const count = Math.min(requested, MAX_READ_POSTS);
        // Default tail reads for workers start after their spawnSeq so earlier units do not leak
        // into their context; an explicit `since` or `seqs` still accesses earlier history.
        const spawnSeq = members().find((member) => member.name === input.member)?.spawnSeq ?? 0;
        const floor = spawnSeq > 0 ? this.#firstIndexAfter(spawnSeq) : 0;
        if (!addressedOnly) {
          const available = this.#posts.length - floor;
          const take = Math.min(available, count);
          posts = this.#posts.slice(this.#posts.length - take);
          const older = available - posts.length;
          if (requested > MAX_READ_POSTS && older > 0) {
            notice = `(${capped}; ${older} older, page forward from since=${spawnSeq})`;
          }
        } else {
          posts = [];
          let older = 0;
          const needOlder = requested > MAX_READ_POSTS;
          for (let index = this.#posts.length - 1; index >= floor; index -= 1) {
            const post = this.#posts[index];
            if (!matchesRead(post)) continue;
            if (posts.length < count) {
              posts.push(post);
              if (!needOlder && posts.length === count) break;
            } else {
              older += 1;
            }
          }
          posts.reverse();
          if (needOlder && older > 0) {
            notice = `(${capped}; ${older} older, page forward from since=${spawnSeq})`;
          }
        }
      }
    }

    const highest = posts.at(-1)?.seq;
    if (highest !== undefined) {
      this.advanceReadUntilMention(input.member, highest, new Set(posts.map((post) => post.seq)));
      if (markReturned)
        this.markDelivered(
          input.member,
          posts.map((post) => post.seq),
        );
    }
    return {
      kind: "posts",
      head: this.head(),
      cursor: highest ?? null,
      posts,
      ...(notice === undefined ? {} : { notice }),
    };
  }

  /** What an anything-mode park at `since` would deliver, without parking or marking it read. */
  fromOthers(member: string, since: number): BoardPost[] {
    return this.#posts
      .slice(this.#firstIndexAfter(since))
      .filter((post) => post.member !== member && !this.isDelivered(member, post.seq));
  }

  /** One post by seq, without marking it read for anyone. */
  post(seq: number): BoardPost | undefined {
    const post = this.#posts[this.#firstIndexAfter(seq - 1)];
    return post?.seq === seq ? post : undefined;
  }

  /**
   * `posts` for delivery to `member`: a post moved to a note and addressed to `member` by name (not
   * `@all` or `@<prefix>`), or as a worker's `[done]` result to its spawner, comes back as a copy
   * carrying the note's whole text, so it needs no `read`. A note over `MAX_DELIVERED_POST_CHARS`,
   * past the `MAX_DELIVERED_TOTAL_CHARS` budget (in order), unreadable, or written before
   * `noteChars` existed stays the stub; the
   * stored posts are never changed.
   */
  expandForDelivery(member: string, posts: readonly BoardPost[]): BoardPost[] {
    const members = this.#lazyMembers();
    let budget = MAX_DELIVERED_TOTAL_CHARS;
    return posts.map((post) => {
      const chars = post.noteChars;
      if (
        chars === undefined ||
        chars > Math.min(MAX_DELIVERED_POST_CHARS, budget) ||
        !this.#addressesByName(member, post, members)
      ) {
        return post;
      }
      // The path is built from the seq as `#flushBatch` wrote it, never parsed from the post.
      const body = readNote(path.join(this.notesDir, `${post.seq}.md`), chars);
      if (body === undefined) return post;
      budget -= body.length;
      return { ...post, body };
    });
  }

  counters(name: string): MemberCounters {
    const { readSeq, lastPostSeq } = this.#boardState(name);
    return { readSeq, lastPostSeq };
  }

  /**
   * Moves the cursor up to `highest`, but never past a post that mentions `member` and is not in
   * `seen`: a tail or `seqs` read, or a `since` past the cursor, skips posts unread, and
   * `swarm_wait` and wake delivery drop what is behind the cursor. Each scanned post ends behind the
   * cursor, so a scan never repeats.
   */
  advanceReadUntilMention(
    member: string,
    highest: number,
    seen: ReadonlySet<number> = new Set(),
  ): void {
    let cursor = this.#readSeq.get(member) ?? 0;
    const members = this.#lazyMembers();
    for (let index = this.#firstIndexAfter(cursor); index < this.#posts.length; index += 1) {
      const post = this.#posts[index];
      if (
        post.seq > highest ||
        (!seen.has(post.seq) &&
          !this.isDelivered(member, post.seq) &&
          this.#addresses(member, post, members))
      )
        break;
      cursor = post.seq;
    }
    this.advanceReadSeq(member, cursor);
  }

  advanceReadSeq(member: string, seq: number): void {
    const next = Math.max(this.#readSeq.get(member) ?? 0, seq);
    this.#readSeq.set(member, next);
    this.#pruneDelivered(member, next);
  }

  /** Whether `seq` was already delivered to `member` beyond its read cursor. */
  isDelivered(member: string, seq: number): boolean {
    return this.#delivered.get(member)?.has(seq) ?? false;
  }

  /** Marks posts returned to `member` as delivered so no later read or wake repeats them. */
  markDelivered(member: string, seqs: Iterable<number>): void {
    const cursor = this.#readSeq.get(member) ?? 0;
    const after = [...seqs].filter((seq) => seq > cursor);
    if (after.length === 0) return;
    let delivered = this.#delivered.get(member);
    if (delivered === undefined) {
      delivered = new Set();
      this.#delivered.set(member, delivered);
    }
    for (const seq of after) delivered.add(seq);
  }

  #pruneDelivered(member: string, cursor: number): void {
    const delivered = this.#delivered.get(member);
    if (delivered === undefined) return;
    for (const seq of delivered) if (seq <= cursor) delivered.delete(seq);
    if (delivered.size === 0) this.#delivered.delete(member);
  }

  /** Rewinds an unacknowledged coordinator wake before shutdown so reload replays it. */
  rewindReadSeq(member: string, seq: number): void {
    this.#readSeq.set(member, Math.max(0, seq));
  }

  park(member: string, since: number, mentionsOnly = true, from?: ReadonlySet<string>): void {
    this.#waits.set(member, { since, mentionsOnly, ...(from === undefined ? {} : { from }) });
  }

  isParked(member: string): boolean {
    return this.#waits.has(member);
  }

  parkState(member: string): { since: number; mentionsOnly: boolean } | undefined {
    const subscription = this.#waits.get(member);
    return subscription === undefined
      ? undefined
      : {
          since: subscription.since,
          // A `from`-scoped park is not a global anything-mode subscription, so shutdown,
          // reload, and hibernation must never widen it into global `mentionsOnly: false`.
          mentionsOnly: subscription.mentionsOnly || subscription.from !== undefined,
        };
  }

  memberTable(): MemberTable {
    return memberTable(this.members(), (name) => this.#boardState(name));
  }

  recentPosts(limit: number): BoardPost[] {
    if (limit <= 0) return [];
    const count = tailCount(limit);
    return count === Number.POSITIVE_INFINITY
      ? [...this.#posts]
      : this.#posts.slice(Math.max(0, this.#posts.length - count));
  }

  wait(input: WaitInput): WaitResult {
    let fromList: string[] | undefined;
    if (input.from !== undefined) {
      fromList = [
        ...new Set(input.from.map((name) => name.trim()).filter((name) => name.length > 0)),
      ];
      if (fromList.length === 0) {
        throw new Error("swarm_wait(from) requires at least one non-empty member name");
      }
    }
    const from = fromList === undefined ? undefined : new Set(fromList);
    const mentionsOnly = input.mentionsOnly ?? from === undefined;
    const head = this.head();
    const readSeq = this.#readSeq.get(input.member) ?? 0;
    const requested = Math.max(input.since ?? readSeq, readSeq);
    const since = Math.min(requested, head);
    const clamped = requested > since;
    const unread: BoardPost[] = [];
    const members = this.#lazyMembers();
    // Tool waits scan from the cursor so a later `since` cannot hide an unread mention; direct
    // board waits keep the explicit since boundary.
    const scanFrom = input.scanFromCursor ? readSeq : since;
    for (let index = this.#firstIndexAfter(scanFrom); index < this.#posts.length; index += 1) {
      const post = this.#posts[index];
      if (this.isDelivered(input.member, post.seq)) continue;
      if (!this.#wakes(input.member, mentionsOnly, post, members, from)) continue;
      unread.push(post);
    }
    if (unread.length > 0) {
      if (unread.length > MAX_WAIT_POSTS) {
        const omitted = unread.length - MAX_WAIT_POSTS;
        // For a `from`-scoped tool wait, `readSeq` may stop before an unread mention from outside
        // `from`; mark the omitted `from` posts delivered so the next `from` wait parks cleanly.
        if (input.scanFromCursor && from !== undefined) {
          this.markDelivered(
            input.member,
            unread.slice(0, omitted).map((post) => post.seq),
          );
        }
        return {
          status: "unread",
          head,
          posts: unread.slice(-MAX_WAIT_POSTS),
          omitted,
        };
      }
      return { status: "unread", head, posts: unread };
    }

    // A tool wait scanned to the head and found nothing deliverable: advance the cursor, keeping
    // any unread mentions from members outside `from` deliverable.
    if (input.scanFromCursor) {
      if (from === undefined) this.advanceReadSeq(input.member, head);
      else this.advanceReadUntilMention(input.member, head);
    }
    this.park(input.member, since, mentionsOnly, from);
    return {
      status: "parked",
      since,
      mentionsOnly,
      ...(fromList !== undefined && fromList.length > 0 ? { from: fromList } : {}),
      ...(clamped ? { note: `since clamped from ${requested} to board head ${head}` } : {}),
    };
  }

  /**
   * Re-arms a park at an already-consumed post seq without re-delivering posts at/below it.
   * Used while a stopped member's revival is in flight; posts strictly after `since` still wake.
   */
  arm(member: string, since: number, mentionsOnly = true): WaitResult {
    const head = this.head();
    const clamped = Math.min(Math.max(since, 0), head);
    const unread: BoardPost[] = [];
    const members = this.#lazyMembers();
    for (let index = this.#firstIndexAfter(clamped); index < this.#posts.length; index += 1) {
      const post = this.#posts[index];
      if (this.isDelivered(member, post.seq)) continue;
      if (!this.#wakes(member, mentionsOnly, post, members)) continue;
      unread.push(post);
    }
    if (unread.length > 0) {
      if (unread.length > MAX_WAIT_POSTS) {
        return {
          status: "unread",
          head,
          posts: unread.slice(-MAX_WAIT_POSTS),
          omitted: unread.length - MAX_WAIT_POSTS,
        };
      }
      return { status: "unread", head, posts: unread };
    }
    this.park(member, clamped, mentionsOnly);
    return { status: "parked", since: clamped, mentionsOnly };
  }

  unregisterWait(member: string): void {
    this.#waits.delete(member);
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#waits.clear();
    }
    // Posts already accepted before close still flush; later calls see #closed immediately.
    const closing = this.#queue.then(() => this.#closeAppendHandle());
    this.#queue = closing.then(
      () => undefined,
      () => undefined,
    );
    await closing;
  }

  #boardState(name: string): MemberBoardState {
    const park = this.#waits.get(name);
    return {
      parkedOn: park?.since ?? null,
      parkedMode:
        park === undefined
          ? null
          : park.mentionsOnly || park.from !== undefined
            ? "mentions"
            : "anything",
      readSeq: this.#readSeq.get(name) ?? 0,
      lastPostSeq: this.#lastPostSeq.get(name) ?? 0,
      lastPostTs: this.#lastPostTs.get(name) ?? null,
    };
  }

  async #closeAppendHandle(): Promise<void> {
    const handle = this.#appendHandle;
    if (handle === undefined) return;
    this.#appendHandle = undefined;
    await handle.close().catch(() => undefined);
  }

  async #load(): Promise<void> {
    let contents: string;
    try {
      contents = await readFile(this.boardFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    const lines = contents.split("\n");
    let lastNonEmpty = -1;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (lines[index].trim() !== "") {
        lastNonEmpty = index;
        break;
      }
    }

    const truncateTail = async (lineNumber: number, salvaged?: string): Promise<void> => {
      const validBytes = Buffer.byteLength(contents.slice(0, validEnd), "utf8");
      await truncate(this.boardFile, validBytes);
      if (salvaged !== undefined) {
        await appendFile(this.boardFile, `${salvaged}\n`);
      }
      try {
        this.onWarn?.(
          `truncated torn tail at line ${lineNumber} in ${path.basename(this.boardFile)}`,
        );
      } catch {
        // Warning listeners must not fail board load.
      }
    };

    const posts: BoardPost[] = [];
    let validEnd = 0;
    let offset = 0;
    let truncatedTail = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const nextOffset = offset + line.length + 1;
      if (line.trim() === "") {
        offset = nextOffset;
        continue;
      }
      let parsed: unknown;
      let parseError: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        parseError = error;
      }
      if (parseError !== undefined) {
        if (index === lastNonEmpty) {
          const leading = leadingJsonObject(line);
          if (leading?.hasTail) {
            try {
              const salvaged = JSON.parse(leading.json) as unknown;
              const rawSalvaged =
                typeof salvaged === "object" && salvaged !== null && !Array.isArray(salvaged)
                  ? (salvaged as Partial<BoardPost>)
                  : undefined;
              const prev = posts.at(-1)?.seq;
              if (
                rawSalvaged !== undefined &&
                typeof rawSalvaged.seq === "number" &&
                Number.isFinite(rawSalvaged.seq) &&
                (prev === undefined || rawSalvaged.seq > prev)
              ) {
                posts.push(toBoardPost(rawSalvaged as Partial<BoardPost> & { seq: number }));
                await truncateTail(index + 1, leading.json);
                truncatedTail = true;
                break;
              }
            } catch {
              // Fall through to full torn-tail truncation.
            }
          }
          await truncateTail(index + 1);
          truncatedTail = true;
          break;
        }
        throw new Error(`malformed board line ${index + 1} in ${this.boardFile}`, {
          cause: parseError,
        });
      }
      const raw =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Partial<BoardPost>)
          : undefined;
      if (raw === undefined || typeof raw.seq !== "number" || !Number.isFinite(raw.seq)) {
        if (index === lastNonEmpty) {
          await truncateTail(index + 1);
          truncatedTail = true;
          break;
        }
        throw new Error(`malformed board line ${index + 1} in ${this.boardFile}: no numeric seq`);
      }
      const previous = posts.at(-1)?.seq;
      if (previous !== undefined && raw.seq <= previous) {
        throw new Error(
          `malformed board line ${index + 1} in ${this.boardFile}: seq ${raw.seq} must ascend above the previous line's ${previous}`,
        );
      }
      posts.push(toBoardPost(raw as Partial<BoardPost> & { seq: number }));
      validEnd = Math.min(contents.length, nextOffset);
      offset = nextOffset;
    }

    if (!truncatedTail && posts.length > 0 && !contents.endsWith("\n")) {
      await appendFile(this.boardFile, "\n");
    }

    this.#posts = posts;
    this.#nextSeq = (posts.at(-1)?.seq ?? 0) + 1;
    for (const post of posts) {
      this.#lastPostSeq.set(post.member, post.seq);
      this.#lastPostTs.set(post.member, post.ts);
    }
  }

  async #flushBatch(): Promise<void> {
    this.#flushScheduled = false;
    const pending = this.#pendingWrites.splice(0, this.#pendingWrites.length);
    const batch: PendingPost[] = [];
    for (const entry of pending) {
      const denied = entry.allowed?.();
      if (denied !== undefined) {
        entry.reject(new Error(denied));
        continue;
      }
      batch.push(entry);
    }
    if (batch.length === 0) return;

    const seq = this.#nextSeq;
    let nextSeq = seq;
    const ts = new Date().toISOString();
    const members = this.members();
    const notes: { file: string; text: string }[] = [];
    const posts: BoardPost[] = batch.map((entry) => {
      const post: BoardPost = {
        seq: nextSeq++,
        ts,
        member: entry.member,
        text: entry.text,
        mentions: storedMentions(entry.mentions, members),
      };
      if (entry.offload) {
        const file = path.join(this.notesDir, `${post.seq}.md`);
        notes.push({ file, text: entry.text });
        post.text = noteStub(entry.text, entry.mentions, file);
        post.noteChars = entry.text.length;
      }
      return post;
    });
    const chunk = posts.map((post) => `${JSON.stringify(post)}\n`).join("");
    try {
      if (this.#appendFailure !== undefined) throw this.#appendFailure;
      // Notes land first, so after a process crash a committed stub never points at a missing file
      // (the directory entry is not fsynced, so a power loss may still lose it). A failed append leaves
      // `#nextSeq` unchanged, and the next post at that seq overwrites the orphaned note.
      await this.#writeNotes(notes);
      await this.#appendChunk(chunk);
    } catch (error) {
      for (const entry of batch) entry.reject(error);
      return;
    }

    this.#nextSeq = nextSeq;
    for (const post of posts) {
      this.#posts.push(post);
      this.#lastPostSeq.set(post.member, post.seq);
      this.#lastPostTs.set(post.member, post.ts);
    }

    const warnings = batch.map((entry) => this.#unresolvedMentions(entry.mentions, members));
    const wokenByPost = this.#dispatch(posts, members, warnings);
    for (let index = 0; index < batch.length; index += 1) {
      const entry = batch[index];
      if (
        entry.member !== COORDINATOR &&
        !isMonitorName(entry.member) &&
        entry.mentions.length === 0 &&
        !isDonePost(entry.text)
      ) {
        const target = this.#resultTarget(entry.member, members);
        const woken = wokenByPost[index];
        if (target !== null && !woken.has(target)) {
          warnings[index].push(
            woken.size === 0
              ? `no @mention or leading [done] — nobody was woken (mention @${target} or start with [done])`
              : `no @mention or leading [done] — @${target} was not woken (mention @${target} or start with [done])`,
          );
        }
      }
      warnings[index] = capWarnings(warnings[index]);
      const post = posts[index];
      try {
        this.onCommit?.(post);
      } catch {
        // Committed posts cannot fail because of UI or watchdog listeners.
      }
      batch[index].resolve({
        seq: post.seq,
        mentions: batch[index].mentions,
        warnings: warnings[index],
      });
    }
  }

  async #writeNotes(notes: readonly { file: string; text: string }[]): Promise<void> {
    if (notes.length === 0) return;
    try {
      await mkdir(this.notesDir, { recursive: true });
      await Promise.all(
        notes.map(async (note) => {
          const handle = await openFile(note.file, "w");
          try {
            await handle.writeFile(note.text);
            await handle.sync();
          } finally {
            await handle.close();
          }
        }),
      );
    } catch (error) {
      throw new Error(`board write failed: note: ${detail(error)}`, { cause: error });
    }
  }

  async #appendChunk(chunk: string): Promise<void> {
    let handle: FileHandle;
    try {
      handle = await this.#openAppendHandle();
    } catch (error) {
      throw new Error(`board write failed: ${detail(error)}`, { cause: error });
    }
    const bytes = Buffer.from(chunk, "utf8");
    try {
      // One write may return short (a disk filling mid-chunk); finishing it surfaces the real error.
      for (let written = 0; written < bytes.length; ) {
        const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
        if (bytesWritten <= 0) throw new Error(`write made no progress at byte ${written}`);
        written += bytesWritten;
      }
      await handle.sync();
    } catch (error) {
      await this.#rollBack(handle, error);
      throw new Error(`board write failed: ${detail(error)}`, { cause: error });
    }
    this.#committedBytes += bytes.length;
  }

  async #openAppendHandle(): Promise<FileHandle> {
    if (this.#appendHandle !== undefined) return this.#appendHandle;
    await mkdir(path.dirname(this.boardFile), { recursive: true });
    const handle = await openFile(this.boardFile, "a");
    try {
      this.#committedBytes = (await handle.stat()).size;
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
    this.#appendHandle = handle;
    return handle;
  }

  /**
   * A failed batch may be on disk in whole or in part (a failed fsync, a short write), yet its posts
   * are rejected and the next batch takes the same seqs. Cut the file back to its committed bytes
   * before anything else lands, or the board would hold a duplicate seq or a torn line mid-file and
   * refuse to open. If the cut fails, refuse every later batch instead: the leftover then stays the
   * file's tail, which a reopen loads (whole lines) or truncates (a torn line).
   */
  async #rollBack(handle: FileHandle, cause: unknown): Promise<void> {
    this.#appendHandle = undefined;
    try {
      await handle.truncate(this.#committedBytes);
      await handle.sync();
    } catch (error) {
      this.#appendFailure = new Error(
        `board write failed: ${path.basename(this.boardFile)} could not be rolled back after a failed append (${detail(cause)}): ${detail(error)}; reopen the session to continue`,
        { cause: error },
      );
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  #unresolvedMentions(mentions: readonly string[], members: readonly BoardMember[]): string[] {
    const warnings: string[] = [];
    let unresolved = 0;
    for (const mention of mentions) {
      if (mention === "all") continue;
      if (members.some((m) => m.state !== "killed" && matchesMentionToken(mention, m.name))) {
        continue;
      }
      const exact = members.find((m) => m.name === mention);
      if (exact === undefined || exact.state === "killed") {
        unresolved += 1;
        if (warnings.length < MAX_WARNING_LINES) {
          const label = `@${clipText(mention, MAX_NAME_LENGTH)}`;
          warnings.push(
            exact === undefined ? `unknown mention ${label}` : `killed mention ${label}`,
          );
        }
      }
    }
    if (unresolved > warnings.length) {
      warnings.push(
        `… and ${unresolved - warnings.length} more unresolved mention${unresolved - warnings.length === 1 ? "" : "s"}`,
      );
    }
    return warnings;
  }

  /**
   * Routes one committed batch. A park is consumed once, with every post of the batch it matches;
   * posts before the batch cannot match, or `wait` would have returned them instead of parking.
   */
  #dispatch(
    posts: readonly BoardPost[],
    members: readonly BoardMember[],
    warnings: string[][],
  ): Set<string>[] {
    const woken = new Set<string>();
    const wokenByPost = posts.map(() => new Set<string>());
    const roster = (): readonly BoardMember[] => members;
    const wake = (
      name: string,
      delivered: BoardPost[],
      index: number,
      mentionsOnly?: boolean,
      omitted = 0,
    ): void => {
      try {
        this.onWake?.(name, delivered, mentionsOnly, omitted);
        for (const post of delivered) {
          const postIndex = posts.indexOf(post);
          if (postIndex >= 0) wokenByPost[postIndex].add(name);
        }
      } catch (error) {
        warnings[index].push(`wake failed for @${name}: ${detail(error)}`);
      }
    };
    for (const [name, subscription] of [...this.#waits]) {
      const matches = posts.filter(
        (post) =>
          post.seq > subscription.since &&
          this.#wakes(name, subscription.mentionsOnly, post, roster, subscription.from),
      );
      if (matches.length === 0) continue;
      this.#waits.delete(name);
      woken.add(name);
      const kept = matches.slice(-MAX_WAIT_POSTS);
      wake(
        name,
        kept,
        posts.indexOf(matches[0]),
        // A `from`-scoped park is not a global anything-mode subscription, so do not trigger
        // global `fromOthers` catch-up on settle.
        subscription.mentionsOnly || subscription.from !== undefined,
        matches.length - kept.length,
      );
    }
    for (let index = 0; index < posts.length; index += 1) {
      for (const member of members) {
        if (
          (member.state !== "working" && member.state !== "waiting") ||
          woken.has(member.name) ||
          this.#waits.has(member.name)
        ) {
          continue;
        }
        if (this.#addresses(member.name, posts[index], roster))
          wake(member.name, [posts[index]], index);
      }
    }
    return wokenByPost;
  }

  /** Whether `post` ends `name`'s park or wait. A member's own post never does. */
  #wakes(
    name: string,
    mentionsOnly: boolean,
    post: BoardPost,
    members: () => readonly BoardMember[],
    from?: ReadonlySet<string>,
  ): boolean {
    if (name === post.member) return false;
    if (from !== undefined && !from.has(post.member)) return false;
    return mentionsOnly ? this.#addresses(name, post, members) : true;
  }

  /** The member list, read at most once per scan and only if something in it needs the list. */
  #lazyMembers(): () => readonly BoardMember[] {
    let members: readonly BoardMember[] | undefined;
    return () => {
      members ??= this.members();
      return members;
    };
  }

  #firstIndexAfter(since: number): number {
    let low = 0;
    let high = this.#posts.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (this.#posts[middle].seq > since) high = middle;
      else low = middle + 1;
    }
    return low;
  }

  /**
   * Whether `post` is addressed to `name`: by a mention, or as the result of a worker `name`
   * spawned. A worker's leading `[done]` post goes to its spawner even without a mention, since a
   * result that mentions no one would otherwise leave the spawner parked forever (#144). It goes to
   * the coordinator once the spawner is killed, as the runtime's own notices do. The coordinator
   * has no spawner, so its unaddressed `[done]` still only ends the run for the watchdog, and a
   * monitor posts only alerts, so its `[done]` addresses no one, as in the runtime's notices.
   */
  #addresses(name: string, post: BoardPost, members: () => readonly BoardMember[]): boolean {
    if (name === post.member) return false;
    if (post.mentions.some((token) => token === "all" || matchesMentionToken(token, name))) {
      return true;
    }
    return this.#isResultFor(name, post, members);
  }

  /** `#addresses` without `@all` and `@<prefix>`: a mention of `name` itself, or its worker's result. */
  #addressesByName(name: string, post: BoardPost, members: () => readonly BoardMember[]): boolean {
    if (name === post.member) return false;
    return post.mentions.includes(name) || this.#isResultFor(name, post, members);
  }

  #isResultFor(name: string, post: BoardPost, members: () => readonly BoardMember[]): boolean {
    if (isMonitorName(post.member) || !isDonePost(post.text)) return false;
    return name === this.#resultTarget(post.member, members());
  }

  #resultTarget(memberName: string, roster: readonly BoardMember[]): string | null {
    const spawner = roster.find((member) => member.name === memberName)?.spawner ?? null;
    if (spawner === null) return null;
    const live = roster.find((member) => member.name === spawner)?.state !== "killed";
    return live ? spawner : COORDINATOR;
  }
}
