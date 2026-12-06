import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, readlink, realpath, rm, stat } from "node:fs/promises";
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
  open: (overrides?: Partial<BoardStoreOptions>) => Promise<BoardStore>;
  cleanup: () => Promise<void>;
}

export function member(name: string, overrides: Partial<BoardMember> = {}): BoardMember {
  return {
    name,
    state: "working",
    model: null,
    workspace: { mode: "inherit", path: "/tmp/pi-swarm-wt" },
    spawner: "coordinator",
    depth: 1,
    ...overrides,
  };
}

export function coordinator(overrides: Partial<BoardMember> = {}): BoardMember {
  return member("coordinator", { spawner: null, depth: 0, ...overrides });
}

export async function createBoardFixture(
  options: { members?: BoardMember[] } = {},
): Promise<BoardFixture> {
  const swarmDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-board-"));
  const boardFile = path.join(swarmDir, "board.jsonl");
  const members = options.members ?? [coordinator()];
  const wakes: WakeCall[] = [];
  const stores: BoardStore[] = [];
  return {
    swarmDir,
    boardFile,
    members,
    wakes,
    open: async (overrides: Partial<BoardStoreOptions> = {}) => {
      const store = await BoardStore.open({
        swarmDir,
        members: () => members,
        onWake: (wakeMember, posts) =>
          wakes.push({ member: wakeMember, posts, at: performance.now() }),
        ...overrides,
      });
      stores.push(store);
      return store;
    },
    cleanup: async () => {
      await Promise.all(stores.map((store) => store.close()));
      await rm(swarmDir, { recursive: true, force: true });
    },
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

export async function countDescriptors(file: string): Promise<number | undefined> {
  let entries: string[];
  try {
    entries = await readdir("/proc/self/fd");
  } catch {
    return undefined;
  }
  const resolved = await realpath(file).catch(() => file);
  const targets = await Promise.all(
    entries.map((entry) => readlink(path.join("/proc/self/fd", entry)).catch(() => undefined)),
  );
  const wanted = new Set([file, resolved, `${file} (deleted)`, `${resolved} (deleted)`]);
  return targets.filter((target) => target !== undefined && wanted.has(target)).length;
}

export function postSeqs(result: ReadBoardResult): number[] {
  return result.kind === "posts" ? result.posts.map((post) => post.seq) : [];
}

export function rosterRow(result: ReadBoardResult, name: string): RosterRow | undefined {
  return result.kind === "roster" ? result.members.find((row) => row.name === name) : undefined;
}
