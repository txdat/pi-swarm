import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  BoardMember,
  BoardPost,
  BoardStoreOptions,
  ReadBoardResult,
  RosterRow,
} from "../../src/board/board-store.ts";
import { BoardStore } from "../../src/board/board-store.ts";

export interface WakeCall {
  member: string;
  posts: BoardPost[];
  at: number;
}

export interface BoardFixture {
  swarmDir: string;
  boardFile: string;
  members: BoardMember[];
  wakes: WakeCall[];
  /**
   * Roster lookups the store made since a test reset this to zero. A read consults the provider once
   * per post it examines, so the count is how much of the board a query walked.
   */
  lookups: { members: number };
  open: (overrides?: Partial<BoardStoreOptions>) => Promise<BoardStore>;
  cleanup: () => Promise<void>;
}

export function member(name: string, overrides: Partial<BoardMember> = {}): BoardMember {
  return {
    name,
    role: "worker",
    state: "working",
    model: null,
    channels: ["main"],
    ...overrides,
  };
}

export function coordinator(overrides: Partial<BoardMember> = {}): BoardMember {
  return member("coordinator", { role: "coordinator", ...overrides });
}

export async function createBoardFixture(
  options: { members?: BoardMember[] } = {},
): Promise<BoardFixture> {
  const swarmDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-board-"));
  const boardFile = path.join(swarmDir, "board.jsonl");
  const members = options.members ?? [coordinator()];
  const wakes: WakeCall[] = [];
  const lookups = { members: 0 };
  return {
    swarmDir,
    boardFile,
    members,
    wakes,
    lookups,
    open: (overrides: Partial<BoardStoreOptions> = {}) =>
      BoardStore.open({
        swarmDir,
        members: () => {
          lookups.members += 1;
          return members;
        },
        onWake: (wakeMember, posts) =>
          wakes.push({ member: wakeMember, posts, at: performance.now() }),
        ...overrides,
      }),
    cleanup: () => rm(swarmDir, { recursive: true, force: true }),
  };
}

export async function readLines(file: string): Promise<BoardPost[]> {
  const text = await readFile(file, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as BoardPost);
}

export function readLinesSync(file: string): BoardPost[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as BoardPost);
}

export async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

export function postSeqs(result: ReadBoardResult): number[] {
  return result.kind === "posts" ? result.posts.map((post) => post.seq) : [];
}

export function rosterRow(result: ReadBoardResult, name: string): RosterRow | undefined {
  return result.kind === "roster" ? result.members.find((row) => row.name === name) : undefined;
}
