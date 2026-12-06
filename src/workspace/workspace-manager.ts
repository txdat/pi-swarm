import { execFile } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

export type WorkspaceMode = "inherit" | "share" | "branch";

export interface WorkspaceRecord {
  mode: WorkspaceMode;
  path: string;
  managed: boolean;
  cleanupPending: boolean;
  /** The repository that owns a managed workspace, verified at prepare time; null for inherit. */
  repoRoot: string | null;
}

export type CleanupResult =
  | { status: "noop" }
  | { status: "cleaned" }
  | { status: "cleanup_pending"; warning: string };

export interface WorkspaceManagerOptions {
  swarmDir: string;
}

export class WorkspaceError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "WorkspaceError";
  }
}

interface GitResult {
  stdout: string;
  stderr: string;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Whether candidate stays inside container. The comparison is lexical so it also works for a path
 * that does not exist yet, which is every target prepare is about to create; the empty relative
 * path is rejected because a container is never itself a workspace.
 */
const within = (container: string, candidate: string): boolean => {
  const relative = path.relative(container, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

/** Whether target exists, whatever its type. */
export const exists = async (target: string): Promise<boolean> => {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
};

/** Runs Git with an explicit working directory: no shell, no process.cwd(), one argv per command. */
const git = (cwd: string, args: readonly string[]): Promise<GitResult> =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() === "" ? error.message : stderr.trim();
      reject(new Error(`git ${args.join(" ")} failed in ${cwd}: ${detail}`, { cause: error }));
    });
  });

/**
 * The Git repository around parentCwd and the commit HEAD names, both checked before anything is
 * created so a managed mode either gets a usable repository or leaves no partial directory behind.
 */
const repositoryWithHead = async (parentCwd: string, mode: WorkspaceMode): Promise<string> => {
  let repoRoot: string;
  try {
    repoRoot = (await git(parentCwd, ["rev-parse", "--show-toplevel"])).stdout.trim();
  } catch (error) {
    throw new WorkspaceError(
      `workspace "${mode}" requires a Git repository: ${parentCwd} is not inside one; make it a Git repository or use workspace "inherit"`,
      error,
    );
  }
  try {
    await git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  } catch (error) {
    throw new WorkspaceError(
      `workspace "${mode}" requires a commit: the Git repository at ${repoRoot} has no HEAD commit yet; commit first or use workspace "inherit"`,
      error,
    );
  }
  return repoRoot;
};

/**
 * Provisions and removes worker working directories for one swarm. Records live with the caller —
 * the persisted roster is their only owner — so the manager holds no per-worker state that a
 * restart could lose.
 */
export class WorkspaceManager {
  private readonly swarmDir: string;
  private readonly worktreesDir: string;
  private readonly clonesDir: string;

  constructor(options: WorkspaceManagerOptions) {
    this.swarmDir = path.resolve(options.swarmDir);
    this.worktreesDir = path.join(this.swarmDir, "worktrees");
    this.clonesDir = path.join(this.swarmDir, "clones");
  }

  async prepare(
    workerName: string,
    mode: WorkspaceMode,
    parentCwd: string,
  ): Promise<WorkspaceRecord> {
    // The parent's own directory is the workspace: no copy, no cleanup, and the path is returned
    // exactly as given so a caller's relative or symlinked form keeps working.
    if (mode === "inherit") {
      return { mode, path: parentCwd, managed: false, cleanupPending: false, repoRoot: null };
    }

    const container = mode === "share" ? this.worktreesDir : this.clonesDir;
    const target = path.resolve(container, workerName);
    if (!within(container, target)) {
      throw new WorkspaceError(
        `worker name "${workerName}" resolves to ${target}, outside the ${mode} container ${container}`,
      );
    }

    const repoRoot = await repositoryWithHead(parentCwd, mode);
    // A retried name finds the workspace of an earlier call here. That workspace is not this
    // call's to delete when the Git command below fails, so only a target this call creates is
    // ever removed.
    const existed = await exists(target);
    await mkdir(container, { recursive: true });
    try {
      if (mode === "share") {
        await git(repoRoot, ["worktree", "add", "--detach", target, "HEAD"]);
      } else {
        await git(repoRoot, ["clone", "--local", repoRoot, target]);
      }
    } catch (error) {
      // Nothing else will clean this up: the caller creates its roster entry only after prepare
      // succeeds, so a partially created target is removed here.
      if (!existed) await this.discard(container, repoRoot, mode, target);
      throw new WorkspaceError(
        `workspace "${mode}" for "${workerName}" could not be created at ${target}: ${reason(error)}`,
        error,
      );
    }

    return { mode, path: target, managed: true, cleanupPending: false, repoRoot };
  }

  /**
   * Removes a managed workspace and reports what happened. It never throws: a removal that fails is
   * reported as cleanup_pending, and the caller persists that flag, so a kill still completes.
   */
  async cleanup(workerName: string, record: WorkspaceRecord): Promise<CleanupResult> {
    if (!record.managed || record.mode === "inherit") return { status: "noop" };

    const target = path.resolve(record.path);
    const container = record.mode === "share" ? this.worktreesDir : this.clonesDir;
    // Both checks are required: the swarm directory keeps an unexpected path out of the workspace
    // tree, and the mode's container keeps a share path from being deleted by a branch record.
    if (!within(this.swarmDir, target) || !within(container, target)) return { status: "noop" };

    if (record.mode === "share") {
      if (record.repoRoot === null) return { status: "noop" };
      try {
        // The repository recorded at prepare time runs the command: the worktree itself can be
        // missing or broken exactly when cleanup runs.
        await git(record.repoRoot, ["worktree", "remove", "--force", target]);
        await git(record.repoRoot, ["worktree", "prune"]);
        return { status: "cleaned" };
      } catch (error) {
        return {
          status: "cleanup_pending",
          warning: this.pendingWarning(workerName, target, error),
        };
      }
    }

    try {
      await rm(target, { recursive: true, force: true });
      return { status: "cleaned" };
    } catch (error) {
      return { status: "cleanup_pending", warning: this.pendingWarning(workerName, target, error) };
    }
  }

  private pendingWarning(workerName: string, target: string, error: unknown): string {
    return `workspace "${workerName}" at ${target} could not be removed and is marked cleanup_pending: ${reason(error)}`;
  }

  private async discard(
    container: string,
    repoRoot: string,
    mode: WorkspaceMode,
    target: string,
  ): Promise<void> {
    if (!within(container, target)) return;
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    if (mode === "share") await git(repoRoot, ["worktree", "prune"]).catch(() => undefined);
  }
}
