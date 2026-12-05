import { type FileHandle, open as openFile, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The states a board row reports: the roster's own set, so the board's table and
 * `swarm({ action: "status" })`'s cannot disagree about a member. `killed` stays in the union but
 * never in a row, because both tables omit that state from their rows and only count it.
 */
export type MemberState = "spawning" | "working" | "waiting" | "stopped" | "killed";

export type MemberRole = "coordinator" | "worker" | "monitor";

export interface BoardMember {
  name: string;
  role: MemberRole;
  state: MemberState;
  model: string | null;
  channels: string[];
  /** The member that spawned this one, `null` for the coordinator. */
  spawner: string | null;
  /** How many spawns below the coordinator this member sits. */
  depth: number;
}

export interface BoardPost {
  seq: number;
  ts: string;
  member: string;
  channel: string;
  text: string;
  mentions: string[];
}

export interface PostReceipt {
  seq: number;
  mentions: string[];
  warnings: string[];
}

export interface RosterRow {
  name: string;
  state: MemberState;
  role: MemberRole;
  model: string | null;
  spawner: string | null;
  depth: number;
  parkedOn: number | null;
  parkedMode: "mentions" | "anything" | null;
  readSeq: number;
  lastPostSeq: number;
  lastPostTs: string | null;
  channels: string[];
}

/**
 * Everything one member's status row reports that the board owns: the live park and the three post
 * counters. `roster.json` holds none of it, so no second copy can disagree with the board's own
 * state, and one projection reads them all for both tables a coordinator reads.
 */
export interface MemberBoardState {
  parkedOn: number | null;
  parkedMode: "mentions" | "anything" | null;
  readSeq: number;
  lastPostSeq: number;
  lastPostTs: string | null;
}

/** The state a member the board holds nothing for reports: no park and zero counters. */
export const NO_BOARD_STATE: MemberBoardState = {
  parkedOn: null,
  parkedMode: null,
  readSeq: 0,
  lastPostSeq: 0,
  lastPostTs: null,
};

/** One member's status row plus the count of the members both tables omit and only count. */
export interface MemberTable {
  members: RosterRow[];
  killedCount: number;
}

/**
 * One member's status row, from the roster fields the provider reports and the state the board owns.
 * Every table a coordinator reads projects through here, so the field set is decided once: a row
 * cannot gain a field on one table and miss it on the other.
 */
export function projectMember(member: BoardMember, state: MemberBoardState): RosterRow {
  return {
    name: member.name,
    state: member.state,
    role: member.role,
    model: member.model,
    spawner: member.spawner,
    depth: member.depth,
    parkedOn: state.parkedOn,
    parkedMode: state.parkedMode,
    readSeq: state.readSeq,
    lastPostSeq: state.lastPostSeq,
    lastPostTs: state.lastPostTs,
    channels: [...member.channels],
  };
}

/**
 * The status table for one set of roster members: the one projection both `read_board({ status:
 * true })` and `swarm({ action: "status" })` report. A killed member keeps its row out of the table
 * and is only counted, the rule both tables apply, so a member that posted and then died leaves both
 * instead of lingering in either.
 */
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

/**
 * The two counters a member's row reports from the board: how far it has read and the seq of its
 * newest post. They are projected out of the board, so no other file holds a copy that a restart
 * could make disagree with it.
 */
export interface MemberCounters {
  readSeq: number;
  lastPostSeq: number;
}

export type ReadBoardResult =
  | { kind: "posts"; posts: BoardPost[] }
  | ({ kind: "roster" } & MemberTable);

export type WaitResult =
  | { status: "unread"; posts: BoardPost[] }
  | { status: "parked"; since: number; mentionsOnly: boolean };

export interface PostInput {
  member: string;
  text: string;
  channel?: string;
  /**
   * A member this post is handed to by the caller that writes it, so no park takes it and no route
   * reports it as undelivered. The spawn's brief is the one such post: the spawn dispatches it to
   * the member's session itself while the member's row still reads `spawning`.
   */
  deliversTo?: string;
}

export interface ReadBoardInput {
  member: string;
  since?: number;
  limit?: number;
  seqs?: number[];
  channel?: string;
  status?: boolean;
}

export interface WaitInput {
  member: string;
  since: number;
  mentionsOnly?: boolean;
}

export interface BoardStoreOptions {
  swarmDir: string;
  members: () => readonly BoardMember[];
  onWake?: (member: string, posts: BoardPost[]) => void;
  /**
   * One call per durable append, after the member wakes for that post are dispatched. A throw is
   * reported as a warning on the receipt: the post is already durable, so an observer can never
   * turn it into a failed post. A returned list is appended to the receipt's warnings, so an
   * observer can report a post it could not route as that post's own receipt says so. `deliversTo`
   * is the member the poster handed the post to, when it named one, so the observer records that
   * hand-over before it decides whether any route still has to take the post.
   */
  onPost?: (post: BoardPost, deliversTo: string | undefined) => readonly string[] | undefined;
}

export class BoardWriteError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "BoardWriteError";
  }
}

const MAIN_CHANNEL = "main";
const DEFAULT_LIMIT = 10;

/**
 * The number of visible posts a tail read takes, matching `slice(-limit)` for every limit above
 * zero: it truncates toward zero, and a positive limit under one — whose negation truncates to the
 * `-0` that `slice` reads as 0 — or `NaN` takes every visible post rather than none.
 */
function tailCount(limit: number): number {
  if (Number.isNaN(limit)) return Number.POSITIVE_INFINITY;
  const count = Math.trunc(limit);
  return count >= 1 ? count : Number.POSITIVE_INFINITY;
}

/** The number of visible posts a since window takes, matching `slice(0, Math.max(limit, 0))`. */
function windowCount(limit: number): number {
  const bounded = Math.max(limit, 0);
  return Number.isNaN(bounded) ? 0 : Math.trunc(bounded);
}

/**
 * A mention opens a word: it starts the text or follows whitespace. A token preceded by anything
 * else — a quotation mark, a parenthesis, a bracket, a comma, a backslash, or the closing backtick
 * of a code span — is not an address. No character is removed before this match, so the word start
 * is the one the author wrote.
 */
const MENTION = /(?:^|(?<=\s))@([a-z0-9][a-z0-9_-]*)/g;

/** The opening line of a fenced code block; the run's length is the length that must close it. */
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

/** A half-open `[start, end)` range of indices into a post's raw text. */
type QuotedRun = readonly [start: number, end: number];

/** The index just past the next run of exactly `length` backticks inside `[from, to)`. */
function closingBackticks(
  text: string,
  from: number,
  to: number,
  length: number,
): number | undefined {
  let index = from;
  while (index < to) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let run = 1;
    while (index + run < to && text[index + run] === "`") run += 1;
    if (run === length) return index + run;
    index += run;
  }
  return undefined;
}

/**
 * The post's quoted runs as half-open index ranges into the raw text: a fenced code block, an
 * inline code span, a double-quoted string, and a blockquote line. Nothing is removed from the
 * text and no offset moves, so the word-start rule reads exactly what the author wrote and a run
 * can never manufacture a word start the author did not write.
 */
function quotedRuns(text: string): QuotedRun[] {
  // A fenced block and a blockquote line are line-shaped, so they are collected first and the
  // spans and strings below are read only outside them.
  const lineRuns: QuotedRun[] = [];
  let fence: { char: string; length: number; start: number } | undefined;
  let offset = 0;

  for (const line of text.split("\n")) {
    const start = offset;
    const end = start + line.length;
    // The line's newline belongs to no run: it keeps the next line's own word start available.
    offset = end + 1;
    const opening = FENCE.exec(line);

    if (fence !== undefined) {
      if (opening !== null && opening[1][0] === fence.char && opening[1].length >= fence.length) {
        lineRuns.push([fence.start, end]);
        fence = undefined;
      }
      continue;
    }
    if (opening !== null) {
      fence = { char: opening[1][0], length: opening[1].length, start };
      continue;
    }
    if (line.trimStart().startsWith(">")) lineRuns.push([start, end]);
  }
  // A fence the post never closes runs to the end, so its content can never address from inside.
  if (fence !== undefined) lineRuns.push([fence.start, text.length]);

  const plain: QuotedRun[] = [];
  let cursor = 0;
  for (const [start, end] of lineRuns) {
    if (start > cursor) plain.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) plain.push([cursor, text.length]);

  const runs: QuotedRun[] = [];
  for (const [from, to] of plain) {
    let index = from;
    while (index < to) {
      const char = text[index];
      if (char === "`") {
        let length = 1;
        while (index + length < to && text[index + length] === "`") length += 1;
        const spanEnd = closingBackticks(text, index + length, to, length);
        // An unmatched run is literal text: it opens no span and quotes nothing.
        if (spanEnd === undefined) {
          index += length;
          continue;
        }
        runs.push([index, spanEnd]);
        index = spanEnd;
        continue;
      }
      if (char === '"') {
        const newline = text.indexOf("\n", index);
        const lineEnd = newline === -1 || newline >= to ? to : newline;
        const close = text.indexOf('"', index + 1);
        // An unpaired quote runs to the end of its own line and never past it.
        const end = close === -1 || close >= lineEnd ? lineEnd : close + 1;
        runs.push([index, end]);
        index = end;
        continue;
      }
      index += 1;
    }
  }

  return [...lineRuns, ...runs];
}

/**
 * The names a post addresses: the `@<name>` matches the word-start pattern finds outside every
 * quoted run. A run only drops the matches inside it, so a token right after a closing backtick or
 * a closing quote stays inert while a token the author starts a word with still addresses. No
 * spelling addresses from inside a run: `\@name` is how a post shows such a token on purpose
 * without addressing it, and a post that must reach a member it also quotes writes the address
 * outside the run. A member therefore addresses another beside a code block or a quote, never
 * inside it.
 */
function addressedNames(text: string): string[] {
  const runs = quotedRuns(text);
  const names = new Set<string>();
  for (const match of text.matchAll(MENTION)) {
    const index = match.index ?? 0;
    if (runs.some(([start, end]) => index >= start && index < end)) continue;
    names.add(match[1]);
  }
  return [...names];
}

interface ParkSubscription {
  since: number;
  mentionsOnly: boolean;
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Append-only shared board for one swarm session. Roster data is read through the injected
 * provider so that CT-2 stays the only writer of member state; this store owns only the posts,
 * the board-derived counters and the park subscriptions.
 *
 * Authorization is not enforced here: CT-2 owns that matrix, so the caller's member name is taken
 * as given and a name the provider does not report is treated as a plain worker on "main".
 */
export class BoardStore {
  private readonly swarmDir: string;
  private readonly boardFile: string;
  private readonly members: () => readonly BoardMember[];
  private readonly onWake: ((member: string, posts: BoardPost[]) => void) | undefined;
  private readonly onPost:
    | ((post: BoardPost, deliversTo: string | undefined) => readonly string[] | undefined)
    | undefined;

  #posts: BoardPost[] = [];
  #nextSeq = 1;
  // The append handle is opened by the first durable post and reused by every later one, so a
  // session pays one open for its lifetime instead of one per post; `close()` owns its teardown.
  #appendHandle: FileHandle | undefined;
  #queue: Promise<void> = Promise.resolve();
  // A read position is never written to the board, so it lives for this store's lifetime only: a
  // restart re-delivers unread posts rather than losing one, because the board is the only owner of
  // this counter and no other file holds a copy that could go stale.
  #readSeq = new Map<string, number>();
  // The timestamp is written wherever the seq is, so a row never reports one post's seq beside
  // another post's time; open() restores both from the durable lines and from no other file.
  #lastPostSeq = new Map<string, number>();
  #lastPostTs = new Map<string, string>();
  // One subscription per member, consumed by the wake it authorizes.
  #waits = new Map<string, ParkSubscription>();

  private constructor(options: BoardStoreOptions) {
    this.swarmDir = options.swarmDir;
    this.boardFile = path.join(options.swarmDir, "board.jsonl");
    this.members = options.members;
    this.onWake = options.onWake;
    this.onPost = options.onPost;
  }

  static async open(options: BoardStoreOptions): Promise<BoardStore> {
    const store = new BoardStore(options);
    await store.#load();
    return store;
  }

  async postMessage(input: PostInput): Promise<PostReceipt> {
    // A post's mentions are the addresses its author made: never a quoted token, never one that does
    // not open a word, and never the posting member itself, which is no one's addressee.
    const mentions = addressedNames(input.text).filter((name) => name !== input.member);
    const channel = input.channel ?? MAIN_CHANNEL;
    const appended = this.#queue.then(() =>
      this.#append({
        member: input.member,
        text: input.text,
        channel,
        mentions,
        ...(input.deliversTo === undefined ? {} : { deliversTo: input.deliversTo }),
      }),
    );
    this.#queue = appended.then(
      () => undefined,
      () => undefined,
    );
    return appended;
  }

  readBoard(input: ReadBoardInput): ReadBoardResult {
    if (input.status === true) return this.#roster();

    // Every mode counts visible posts only, and each walk starts where its window starts: the tail
    // at the newest post, the since window at the first post after `since`, and the seqs mode at a
    // search per named seq. A walk therefore never examines a post its result cannot use, and none
    // of them depends on the board being shorter than it is. The tail walks back until it holds its
    // window; the since window costs the posts after `since` up to its limit plus the ones it had to
    // hide; and the seqs mode costs one search and at most one examined post per named seq, so it
    // costs its result rather than the board.
    let posts: BoardPost[];
    if (input.seqs !== undefined) {
      // The seqs ascend, so one binary search per named seq finds it without the board's length
      // mattering. A seq the search lands past, an unknown seq, and a duplicate all cost nothing
      // extra: only the post whose seq is the one asked for is taken, and the sorted de-duplicated
      // request keeps the result in board order.
      const wanted = [...new Set(input.seqs)].sort((left, right) => left - right);
      posts = [];
      for (const seq of wanted) {
        const index = this.#firstIndexAfter(seq - 1);
        if (index >= this.#posts.length) break;
        const post = this.#posts[index];
        if (post.seq !== seq) continue;
        if (!this.#sees(input.member, post, input.channel)) continue;
        posts.push(post);
      }
    } else {
      const limit = input.limit ?? DEFAULT_LIMIT;
      const since = input.since;
      if (since !== undefined) {
        posts = this.#sinceWindow(input.member, input.channel, since, limit);
      } else {
        posts = limit <= 0 ? [] : this.#tail(input.member, input.channel, tailCount(limit));
      }
    }

    const highest = posts.at(-1)?.seq;
    if (highest !== undefined) {
      this.#readSeq.set(input.member, Math.max(this.#readSeq.get(input.member) ?? 0, highest));
    }
    return { kind: "posts", posts };
  }

  /**
   * The board's own counters for one member, defaulting to 0 for a member that has read nothing and
   * posted nothing. Both come from the durable lines and this store's read positions, never from the
   * roster: a member the board does not report reads as 0, as its status row already does.
   */
  counters(name: string): MemberCounters {
    const { readSeq, lastPostSeq } = this.#boardState(name);
    return { readSeq, lastPostSeq };
  }

  /**
   * One member's live park and post counters, read from the stores that own them: the park
   * subscriptions, the read positions, and the durable lines' newest post per member. This is the
   * one reader of that state, so the row `memberTable()` projects and the numbers `counters()`
   * answers cannot describe different moments.
   */
  #boardState(name: string): MemberBoardState {
    // The park's mode and point come from the one subscription, so they clear together when a wake
    // consumes it and can never describe different parks.
    const park = this.#waits.get(name);
    return {
      parkedOn: park?.since ?? null,
      parkedMode: park === undefined ? null : park.mentionsOnly ? "mentions" : "anything",
      readSeq: this.#readSeq.get(name) ?? 0,
      lastPostSeq: this.#lastPostSeq.get(name) ?? 0,
      lastPostTs: this.#lastPostTs.get(name) ?? null,
    };
  }

  /**
   * The live member table: one row per member the provider reports, minus the killed ones, each
   * projected from its roster fields and the state this store owns. It is the table
   * `read_board({ status: true })` returns and the one `swarm({ action: "status" })` reports, so the
   * two can neither gain nor lose a field apart from each other.
   */
  memberTable(): MemberTable {
    return memberTable(this.members(), (name) => this.#boardState(name));
  }

  /**
   * The newest `limit` posts `member` may see, without moving it: a member's `readSeq` moves only
   * when that member reads through `readBoard`. A drawing TUI or a restore that peeked through
   * `readBoard` would look like the member had read the board, so every read-only observer comes
   * here instead.
   */
  recentPosts(member: string, limit: number): BoardPost[] {
    if (limit <= 0) return [];
    return this.#tail(member, undefined, tailCount(limit));
  }

  wait(input: WaitInput): WaitResult {
    const mentionsOnly = input.mentionsOnly ?? true;
    const since = input.since;
    const unread: BoardPost[] = [];
    for (let index = this.#firstIndexAfter(since); index < this.#posts.length; index += 1) {
      const post = this.#posts[index];
      if (!this.#sees(input.member, post, undefined)) continue;
      if (mentionsOnly && !this.#mentions(input.member, post)) continue;
      unread.push(post);
    }
    if (unread.length > 0) return { status: "unread", posts: unread };

    this.#waits.set(input.member, { since, mentionsOnly });
    return { status: "parked", since, mentionsOnly };
  }

  unregisterWait(member: string): void {
    this.#waits.delete(member);
  }

  /**
   * Frees the parks and closes the append handle. The close is registered as the next step of the
   * write queue instead of awaiting the queue it reads: a post accepted while the close drains would
   * otherwise chain onto the queue after the handle was taken, and write through a handle being
   * closed, which rejects with `EBADF` or lands a line in the file that no seq records. Being a
   * queue step makes it run after every append already accepted and before any post accepted later,
   * and that post then opens its own handle. A second close finds no handle, so it resolves.
   */
  async close(): Promise<void> {
    this.#waits.clear();
    const closing = this.#queue.then(() => this.#closeAppendHandle());
    this.#queue = closing.then(
      () => undefined,
      () => undefined,
    );
    await closing;
  }

  /** Closes the append handle, if one is open: every line it wrote is already synced. */
  async #closeAppendHandle(): Promise<void> {
    const handle = this.#appendHandle;
    if (handle === undefined) return;
    this.#appendHandle = undefined;
    // A close failure cannot undo a synced line, and throwing here would report a committed post or
    // a successful close as failed.
    await handle.close().catch(() => undefined);
  }

  async #load(): Promise<void> {
    // Reading only: open() creates no file and no directory, so a failed first append leaves no
    // board behind. A malformed line, or one whose seq does not ascend, ends the load and is the
    // caller's to back up.
    let contents: string;
    try {
      contents = await readFile(this.boardFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    const posts: BoardPost[] = [];
    contents.split("\n").forEach((line, index) => {
      if (line.trim() === "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new Error(`malformed board line ${index + 1} in ${this.boardFile}`, { cause: error });
      }
      if (typeof (parsed as BoardPost).seq !== "number") {
        throw new Error(`malformed board line ${index + 1} in ${this.boardFile}: no numeric seq`);
      }
      // The seqs ascend because only this store writes the board, and #append assigns each seq from
      // #nextSeq = the last seq + 1. A read locates its window by seq, so a file whose seqs do not
      // ascend is one this store did not write: it is rejected here rather than silently misread,
      // and the caller's own load-error path backs it up and starts an empty board.
      const previous = posts.at(-1)?.seq;
      const seq = (parsed as BoardPost).seq;
      if (previous !== undefined && seq <= previous) {
        throw new Error(
          `malformed board line ${index + 1} in ${this.boardFile}: seq ${seq} must ascend above the previous line's ${previous}`,
        );
      }
      posts.push(parsed as BoardPost);
    });

    this.#posts = posts;
    this.#nextSeq = (posts.at(-1)?.seq ?? 0) + 1;
    // The newest post per member is the pair a status row reports, so a reload restores both from
    // the durable lines instead of making that member post again to appear. A read position is not
    // on the board, so open() restores none and unread posts are re-delivered as before.
    for (const post of posts) {
      this.#lastPostSeq.set(post.member, post.seq);
      this.#lastPostTs.set(post.member, post.ts);
    }
  }

  async #append(draft: {
    member: string;
    text: string;
    channel: string;
    mentions: string[];
    /** The member the caller hands this post to, which is then no delivery route's to take. */
    deliversTo?: string;
  }): Promise<PostReceipt> {
    // The seq is assigned only after the line is flushed to disk, so a failed append consumes no
    // seq and wakes nobody, and no waiter can observe a post that is not yet durable.
    const post: BoardPost = {
      seq: this.#nextSeq,
      ts: new Date().toISOString(),
      member: draft.member,
      channel: draft.channel,
      text: draft.text,
      mentions: draft.mentions,
    };
    await this.#appendLine(post);

    this.#nextSeq = post.seq + 1;
    this.#posts.push(post);
    this.#lastPostSeq.set(post.member, post.seq);
    this.#lastPostTs.set(post.member, post.ts);

    const warnings = this.#unresolvedMentions(post.mentions);
    this.#dispatch(post, warnings, draft.deliversTo);
    // Observers run after the member wakes for the same post, so a member woken by it is already
    // busy when an observer asks for a turn, and never after a post that is not on disk. An
    // observer reports a post it could not route by returning warnings, which join the board's own
    // and are never a reason to fail a post that is already durable.
    try {
      const reported = this.onPost?.(post, draft.deliversTo);
      if (reported !== undefined) warnings.push(...reported);
    } catch (error) {
      warnings.push(`post observer failed: ${detail(error)}`);
    }
    return { seq: post.seq, mentions: post.mentions, warnings };
  }

  async #appendLine(post: BoardPost): Promise<void> {
    const line = `${JSON.stringify(post)}\n`;
    // The line is synced before this resolves, so the seq is assigned after it and every wake and
    // observer for the post runs after that: nothing ever observes a post that is not durable.
    try {
      const handle = await this.#appendHandleTo();
      await handle.write(line);
      await handle.sync();
    } catch (error) {
      // One handle serves every post, and a failed append keeps it: an append handle is opened with
      // `O_APPEND`, so a fresh one lands after a partial line exactly as this one would, and the
      // next post's sync makes both durable. The failed append still consumes no seq and wakes
      // nobody, and the lines before it stay as they are.
      throw new BoardWriteError(`board write failed: ${detail(error)}`, error);
    }
  }

  /**
   * The handle every append writes through, opened on the first post that needs one. Opening here
   * rather than in `open()` keeps the store's read-only open: a store that never posts creates
   * neither the directory nor the file, and a corrupt board can be moved aside and reopened without
   * having been created.
   */
  async #appendHandleTo(): Promise<FileHandle> {
    this.#appendHandle ??= await openFile(this.boardFile, "a");
    return this.#appendHandle;
  }

  #unresolvedMentions(mentions: readonly string[]): string[] {
    const warnings: string[] = [];
    for (const mention of mentions) {
      if (mention === "all") continue;
      const target = this.#member(mention);
      if (target === undefined) warnings.push(`unknown mention @${mention}`);
      else if (target.state === "killed") warnings.push(`killed mention @${mention}`);
    }
    return warnings;
  }

  #dispatch(post: BoardPost, warnings: string[], deliversTo?: string): void {
    for (const [name, subscription] of [...this.#waits]) {
      // The poster's own hand-over is the delivery of this post to that member: no park takes it.
      if (name === deliversTo) continue;
      if (post.seq <= subscription.since) continue;
      if (!this.#visibleTo(name, post.channel)) continue;
      if (subscription.mentionsOnly && !this.#mentions(name, post)) continue;

      this.#waits.delete(name);
      try {
        this.onWake?.(name, [post]);
      } catch (error) {
        // The post is already durable, so a failing handler may not turn it into a failed post.
        warnings.push(`wake failed for @${name}: ${detail(error)}`);
      }
    }
  }

  #roster(): ReadBoardResult {
    // One projection for both tables: the park point, its mode, and the counters come from the
    // board's own state, and the roster contributes only the fields it owns.
    return { kind: "roster", ...this.memberTable() };
  }

  #member(name: string): BoardMember | undefined {
    return this.members().find((target) => target.name === name);
  }

  /** Whether `member` may see `post`, and it is in `channel` when the read names one. */
  #sees(member: string, post: BoardPost, channel: string | undefined): boolean {
    return (
      this.#visibleTo(member, post.channel) && (channel === undefined || post.channel === channel)
    );
  }

  /**
   * The index of the first post whose seq is above `since`, or `#posts.length` when none is. A seq
   * read at each step replaces a scan of every seq, which holds because `#posts` is ordered by
   * strictly ascending seq at every read: `#load` appends the durable lines in the order it read
   * them and `#append` pushes only the next seq, which is the last post's + 1.
   */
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

  /** The first `limit` posts `member` may see after `since`, oldest first. */
  #sinceWindow(
    member: string,
    channel: string | undefined,
    since: number,
    limit: number,
  ): BoardPost[] {
    const wanted = windowCount(limit);
    const posts: BoardPost[] = [];
    for (let index = this.#firstIndexAfter(since); index < this.#posts.length; index += 1) {
      if (posts.length >= wanted) break;
      const post = this.#posts[index];
      if (this.#sees(member, post, channel)) posts.push(post);
    }
    return posts;
  }

  /**
   * The newest `count` posts `member` may see, oldest first. The walk starts at the newest post and
   * stops once it holds `count`, so it examines the posts its result needs instead of the board; the
   * board's seq order, which `#firstIndexAfter` states, is what makes walking back and reversing
   * yield posts in board order.
   */
  #tail(member: string, channel: string | undefined, count: number): BoardPost[] {
    const posts: BoardPost[] = [];
    for (let index = this.#posts.length - 1; index >= 0 && posts.length < count; index -= 1) {
      const post = this.#posts[index];
      if (this.#sees(member, post, channel)) posts.push(post);
    }
    return posts.reverse();
  }

  /**
   * Whether `name` may see a post on `channel`. Two roles reach every channel: the monitor, which
   * watches the whole swarm, and the coordinator, which sees every channel as the monitor does, the
   * way `agy`'s coordinator watches all of them. The role decides this and not the member's
   * `channels`, which only records what a spawn asked for and is what the status tables display, so
   * a coordinator is never limited to the channels its roster row names.
   */
  #visibleTo(name: string, channel: string): boolean {
    const target = this.#member(name);
    if (target?.role === "monitor" || target?.role === "coordinator") return true;
    if (channel === MAIN_CHANNEL) return true;
    return target?.channels.includes(channel) ?? false;
  }

  #mentions(name: string, post: BoardPost): boolean {
    // A broadcast never wakes the member that wrote it. `all` stays in the recorded mention set,
    // because that is what every other parked member matches, so the author is excluded here.
    if (name === post.member) return false;
    return post.mentions.includes(name) || post.mentions.includes("all");
  }
}
