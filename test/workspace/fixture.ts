import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  WorkspaceManager,
  type WorkspaceMode,
  type WorkspaceRecord,
} from "../../src/workspace/workspace-manager.ts";

const run = promisify(execFile);

/** Git with a fixed author, so a test's own commits work without the host's Git identity. */
export async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run(
    "git",
    ["-c", "user.name=Pi Swarm Test", "-c", "user.email=swarm@example.com", ...args],
    { cwd },
  );
  return stdout.trim();
}

export interface WorkspaceFixture {
  /** The temp directory holding the repository and the swarm directory. */
  base: string;
  swarmDir: string;
  repo: string;
  /** The repository's commit at the time the fixture was built. */
  head: string;
  manager: WorkspaceManager;
  cleanup: () => Promise<void>;
}

/** A temp base with a one-commit repository at `<base>/repo` and an uncreated `<base>/swarm`. */
export async function createWorkspaceFixture(): Promise<WorkspaceFixture> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-workspace-")));
  const repo = path.join(base, "repo");
  await mkdir(repo);
  await git(repo, ["init", "--quiet", "--initial-branch=main"]);
  await writeFile(path.join(repo, "file.txt"), "base");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "--quiet", "-m", "init"]);
  const head = await git(repo, ["rev-parse", "HEAD"]);
  const swarmDir = path.join(base, "swarm");
  return {
    base,
    swarmDir,
    repo,
    head,
    manager: new WorkspaceManager({ swarmDir }),
    cleanup: () => removeTree(base),
  };
}

export interface WorktreeEntry {
  path: string;
  head: string | undefined;
  detached: boolean;
  branch: string | undefined;
}

/** `git worktree list --porcelain`, one entry per registered worktree. */
export async function worktreeEntries(repo: string): Promise<WorktreeEntry[]> {
  const out = await git(repo, ["worktree", "list", "--porcelain"]);
  return out
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const entry: WorktreeEntry = {
        path: "",
        head: undefined,
        detached: false,
        branch: undefined,
      };
      for (const line of block.split("\n")) {
        if (line.startsWith("worktree ")) entry.path = line.slice("worktree ".length);
        else if (line.startsWith("HEAD ")) entry.head = line.slice("HEAD ".length);
        else if (line === "detached") entry.detached = true;
        else if (line.startsWith("branch ")) entry.branch = line.slice("branch ".length);
      }
      return entry;
    });
}

/** The commit a checkout's `HEAD` names. */
export async function head(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "HEAD"]);
}

export async function readText(file: string): Promise<string> {
  return readFile(file, "utf8");
}

export async function listDir(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch {
    return [];
  }
}

export async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

export async function removeTree(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

/** Prepares a workspace and returns only its record, as most tests need. */
export async function prepare(
  manager: WorkspaceManager,
  workerName: string,
  mode: WorkspaceMode,
  parentCwd: string,
): Promise<WorkspaceRecord> {
  return (await manager.prepareWithWarnings(workerName, mode, parentCwd)).record;
}
