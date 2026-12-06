import { type FileHandle, open as openFile, readFile } from "node:fs/promises";
import path from "node:path";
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
}

export interface BoardPost {
  seq: number;
  ts: string;
  member: string;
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
  model: string | null;
  workspace: MemberWorkspace;
  spawner: string | null;
  depth: number;
  parkedOn: number | null;
  parkedMode: "mentions" | "anything" | null;
  readSeq: number;
  lastPostSeq: number;
  lastPostTs: string | null;
}

export interface MemberBoardState {
  parkedOn: number | null;
  parkedMode: "mentions" | "anything" | null;
  readSeq: number;
  lastPostSeq: number;
  lastPostTs: string | null;
}

export const NO_BOARD_STATE: MemberBoardState = {
  parkedOn: null,
  parkedMode: null,
  readSeq: 0,
  lastPostSeq: 0,
  lastPostTs: null,
};

export interface MemberTable {
  members: RosterRow[];
  killedCount: number;
}

export function projectMember(member: BoardMember, state: MemberBoardState): RosterRow {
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
    lastPostSeq: state.lastPostSeq,
    lastPostTs: state.lastPostTs,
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

export interface MemberCounters {
  readSeq: number;
  lastPostSeq: number;
}

export type ReadBoardResult =
  | { kind: "posts"; head: number; posts: BoardPost[] }
  | ({ kind: "roster" } & MemberTable);

export type WaitResult =
  | { status: "unread"; head: number; posts: BoardPost[] }
  | { status: "parked"; since: number; mentionsOnly: boolean; note?: string };

export interface PostInput {
  member: string;
  text: string;
}

export interface ReadBoardInput {
  member: string;
  since?: number;
  limit?: number;
  seqs?: number[];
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
  onCommit?: (post: BoardPost) => void;
}

const DEFAULT_SINCE_LIMIT = 50;
const DEFAULT_TAIL_LIMIT = 20;
const MENTION = /(?:^|(?<=\s))@([a-z0-9][a-z0-9_-]*)/g;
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
      if (open !== null && open[1][0] === fence.char && open[1].length >= fence.len) {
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
  for (const match of stripCode(text).matchAll(MENTION)) names.add(match[1]);
  return [...names];
}

/** Whether `@token` addresses `memberName` (exact match or numbered group `<token>-<digits>`). */
export function matchesMentionToken(token: string, memberName: string): boolean {
  if (memberName === token) return true;
  if (!memberName.startsWith(`${token}-`)) return false;
  const suffix = memberName.slice(token.length + 1);
  return suffix.length > 0 && /^\d+$/.test(suffix);
}

interface ParkSubscription {
  since: number;
  mentionsOnly: boolean;
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Flat append-only shared board and unified reactive wake router for one swarm session.
 */
export class BoardStore {
  private readonly boardFile: string;
  private readonly members: () => readonly BoardMember[];
  private readonly onWake: ((member: string, posts: BoardPost[]) => void) | undefined;
  private readonly onCommit: ((post: BoardPost) => void) | undefined;

  #posts: BoardPost[] = [];
  #nextSeq = 1;
  #appendHandle: FileHandle | undefined;
  #queue: Promise<void> = Promise.resolve();
  #readSeq = new Map<string, number>();
  #lastPostSeq = new Map<string, number>();
  #lastPostTs = new Map<string, string>();
  #waits = new Map<string, ParkSubscription>();

  private constructor(options: BoardStoreOptions) {
    this.boardFile = path.join(options.swarmDir, "board.jsonl");
    this.members = options.members;
    this.onWake = options.onWake;
    this.onCommit = options.onCommit;
  }

  static async open(options: BoardStoreOptions): Promise<BoardStore> {
    const store = new BoardStore(options);
    await store.#load();
    return store;
  }

  head(): number {
    return this.#posts.at(-1)?.seq ?? 0;
  }

  async postMessage(input: PostInput): Promise<PostReceipt> {
    const mentions = addressedNames(input.text).filter((name) => name !== input.member);
    const appended = this.#queue.then(() =>
      this.#append({ member: input.member, text: input.text, mentions }),
    );
    this.#queue = appended.then(
      () => undefined,
      () => undefined,
    );
    return appended;
  }

  readBoard(input: ReadBoardInput): ReadBoardResult {
    return input.status === true
      ? { kind: "roster", ...this.memberTable() }
      : this.readPosts(input);
  }

  readPosts(input: Omit<ReadBoardInput, "status">): {
    kind: "posts";
    head: number;
    posts: BoardPost[];
  } {
    let posts: BoardPost[];
    if (input.seqs !== undefined) {
      const wanted = [...new Set(input.seqs)].sort((left, right) => left - right);
      posts = [];
      for (const seq of wanted) {
        const index = this.#firstIndexAfter(seq - 1);
        if (index >= this.#posts.length) break;
        const post = this.#posts[index];
        if (post.seq === seq) posts.push(post);
      }
    } else if (input.since !== undefined) {
      const limit = windowCount(input.limit ?? DEFAULT_SINCE_LIMIT);
      const start = this.#firstIndexAfter(input.since);
      posts = limit === 0 ? [] : this.#posts.slice(start, start + limit);
    } else {
      const limit = input.limit ?? DEFAULT_TAIL_LIMIT;
      if (limit <= 0) posts = [];
      else {
        const count = tailCount(limit);
        posts =
          count === Number.POSITIVE_INFINITY
            ? [...this.#posts]
            : this.#posts.slice(Math.max(0, this.#posts.length - count));
      }
    }

    const highest = posts.at(-1)?.seq;
    if (highest !== undefined) this.advanceReadSeq(input.member, highest);
    return { kind: "posts", head: this.head(), posts };
  }

  counters(name: string): MemberCounters {
    const { readSeq, lastPostSeq } = this.#boardState(name);
    return { readSeq, lastPostSeq };
  }

  advanceReadSeq(member: string, seq: number): void {
    this.#readSeq.set(member, Math.max(this.#readSeq.get(member) ?? 0, seq));
  }

  park(member: string, since: number, mentionsOnly = true): void {
    this.#waits.set(member, { since, mentionsOnly });
  }

  isParked(member: string): boolean {
    return this.#waits.has(member);
  }

  parkState(member: string): { since: number; mentionsOnly: boolean } | undefined {
    const subscription = this.#waits.get(member);
    return subscription === undefined
      ? undefined
      : { since: subscription.since, mentionsOnly: subscription.mentionsOnly };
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
    const mentionsOnly = input.mentionsOnly ?? true;
    const head = this.head();
    const since = Math.min(input.since, head);
    const clamped = input.since > since;
    const unread: BoardPost[] = [];
    for (let index = this.#firstIndexAfter(since); index < this.#posts.length; index += 1) {
      const post = this.#posts[index];
      if (mentionsOnly && !this.#mentions(input.member, post)) continue;
      unread.push(post);
    }
    if (unread.length > 0) return { status: "unread", head, posts: unread };

    this.park(input.member, since, mentionsOnly);
    return {
      status: "parked",
      since,
      mentionsOnly,
      ...(clamped ? { note: `since clamped from ${input.since} to board head ${head}` } : {}),
    };
  }

  unregisterWait(member: string): void {
    this.#waits.delete(member);
  }

  async close(): Promise<void> {
    this.#waits.clear();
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
      parkedMode: park === undefined ? null : park.mentionsOnly ? "mentions" : "anything",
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

    const posts: BoardPost[] = [];
    contents.split("\n").forEach((line, index) => {
      if (line.trim() === "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new Error(`malformed board line ${index + 1} in ${this.boardFile}`, { cause: error });
      }
      const raw = parsed as Partial<BoardPost>;
      if (typeof raw.seq !== "number") {
        throw new Error(`malformed board line ${index + 1} in ${this.boardFile}: no numeric seq`);
      }
      const previous = posts.at(-1)?.seq;
      if (previous !== undefined && raw.seq <= previous) {
        throw new Error(
          `malformed board line ${index + 1} in ${this.boardFile}: seq ${raw.seq} must ascend above the previous line's ${previous}`,
        );
      }
      const post: BoardPost = {
        seq: raw.seq,
        ts: String(raw.ts ?? ""),
        member: String(raw.member ?? ""),
        text: String(raw.text ?? ""),
        mentions: Array.isArray(raw.mentions) ? raw.mentions.map(String) : [],
      };
      posts.push(post);
    });

    this.#posts = posts;
    this.#nextSeq = (posts.at(-1)?.seq ?? 0) + 1;
    for (const post of posts) {
      this.#lastPostSeq.set(post.member, post.seq);
      this.#lastPostTs.set(post.member, post.ts);
    }
  }

  async #append(draft: { member: string; text: string; mentions: string[] }): Promise<PostReceipt> {
    const post: BoardPost = {
      seq: this.#nextSeq,
      ts: new Date().toISOString(),
      member: draft.member,
      text: draft.text,
      mentions: draft.mentions,
    };
    await this.#appendLine(post);

    this.#nextSeq = post.seq + 1;
    this.#posts.push(post);
    this.#lastPostSeq.set(post.member, post.seq);
    this.#lastPostTs.set(post.member, post.ts);

    const members = this.members();
    const warnings = this.#unresolvedMentions(post.mentions, members);
    this.#dispatch(post, members, warnings);
    try {
      this.onCommit?.(post);
    } catch {
      // Committed posts cannot fail because of UI or watchdog listeners.
    }
    return { seq: post.seq, mentions: post.mentions, warnings };
  }

  async #appendLine(post: BoardPost): Promise<void> {
    const line = `${JSON.stringify(post)}\n`;
    try {
      this.#appendHandle ??= await openFile(this.boardFile, "a");
      await this.#appendHandle.write(line);
      await this.#appendHandle.sync();
    } catch (error) {
      throw new Error(`board write failed: ${detail(error)}`, { cause: error });
    }
  }

  #unresolvedMentions(mentions: readonly string[], members: readonly BoardMember[]): string[] {
    const warnings: string[] = [];
    for (const mention of mentions) {
      if (mention === "all") continue;
      if (members.some((m) => m.state !== "killed" && matchesMentionToken(mention, m.name))) {
        continue;
      }
      const exact = members.find((m) => m.name === mention);
      if (exact === undefined) warnings.push(`unknown mention @${mention}`);
      else if (exact.state === "killed") warnings.push(`killed mention @${mention}`);
    }
    return warnings;
  }

  #dispatch(post: BoardPost, members: readonly BoardMember[], warnings: string[]): void {
    const woken = new Set<string>();
    const wake = (name: string): void => {
      woken.add(name);
      try {
        this.onWake?.(name, [post]);
      } catch (error) {
        warnings.push(`wake failed for @${name}: ${detail(error)}`);
      }
    };
    for (const [name, subscription] of [...this.#waits]) {
      if (post.seq <= subscription.since) continue;
      if (subscription.mentionsOnly && !this.#mentions(name, post)) continue;
      this.#waits.delete(name);
      wake(name);
    }
    for (const member of members) {
      if ((member.state !== "working" && member.state !== "waiting") || woken.has(member.name)) {
        continue;
      }
      if (this.#mentions(member.name, post)) wake(member.name);
    }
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

  #mentions(name: string, post: BoardPost): boolean {
    if (name === post.member) return false;
    return post.mentions.some((token) => token === "all" || matchesMentionToken(token, name));
  }
}
