import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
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

export interface PreparedWorkspace {
  record: WorkspaceRecord;
  warnings: string[];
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
        resolve({ stdout });
        return;
      }
      const detail = stderr.trim() === "" ? error.message : stderr.trim();
      reject(new Error(`git ${args.join(" ")} failed in ${cwd}: ${detail}`, { cause: error }));
    });
  });

/**
 * Whether `target` is a linked worktree of `repoRoot` whose registration is gone: its `.git` file
 * names an admin directory inside `repoRoot` that no longer exists or no longer points back at it.
 * Anything unreadable, or a plain directory, is not proven orphaned.
 */
const orphanedWorktree = async (repoRoot: string, target: string): Promise<boolean> => {
  try {
    const link = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(path.join(target, ".git"), "utf8"));
    if (link === null) return false;
    const admin = path.resolve(target, link[1]);
    if (!within(repoRoot, admin) && !within(await realpath(repoRoot), admin)) return false;
    const back = await readFile(path.join(admin, "gitdir"), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (back === undefined) return true;
    const named = path.dirname(path.resolve(admin, back.trim()));
    return named !== target && named !== (await realpath(target));
  } catch {
    return false;
  }
};

interface RepoHead {
  parentTopLevel: string;
  mainRepoRoot: string;
  headSha: string;
}

/**
 * Resolves the owning repository around parentCwd, its exact HEAD commit, and (when inside a
 * linked worktree) the main repository root that owns `.git/worktrees/`.
 */
const repositoryWithHead = async (parentCwd: string, mode: WorkspaceMode): Promise<RepoHead> => {
  let parentTopLevel: string;
  try {
    parentTopLevel = (await git(parentCwd, ["rev-parse", "--show-toplevel"])).stdout.trim();
  } catch (error) {
    throw new WorkspaceError(
      `workspace "${mode}" requires a Git repository: ${parentCwd} is not inside one; make it a Git repository or use workspace "inherit"`,
      error,
    );
  }
  let headSha: string;
  try {
    headSha = (await git(parentTopLevel, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
  } catch (error) {
    throw new WorkspaceError(
      `workspace "${mode}" requires a commit: the Git repository at ${parentTopLevel} has no HEAD commit yet; commit first or use workspace "inherit"`,
      error,
    );
  }
  const commonDirRaw = (
    await git(parentTopLevel, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).stdout.trim();
  const commonDir = path.isAbsolute(commonDirRaw)
    ? commonDirRaw
    : path.resolve(parentTopLevel, commonDirRaw);
  const mainRepoRoot = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
  return { parentTopLevel, mainRepoRoot, headSha };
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
    const { record } = await this.prepareWithWarnings(workerName, mode, parentCwd);
    return record;
  }

  async prepareWithWarnings(
    workerName: string,
    mode: WorkspaceMode,
    parentCwd: string,
    /** Awaited before anything is created on disk, so the caller can persist what to reclaim. */
    planned?: (record: WorkspaceRecord) => Promise<unknown>,
  ): Promise<PreparedWorkspace> {
    // The parent's own directory is the workspace: no copy, no cleanup, and the path is returned
    // exactly as given so a caller's relative or symlinked form keeps working.
    if (mode === "inherit") {
      return {
        record: { mode, path: parentCwd, managed: false, cleanupPending: false, repoRoot: null },
        warnings: [],
      };
    }

    const container = mode === "share" ? this.worktreesDir : this.clonesDir;
    const target = path.resolve(container, workerName);
    if (!within(container, target)) {
      throw new WorkspaceError(
        `worker name "${workerName}" resolves to ${target}, outside the ${mode} container ${container}`,
      );
    }

    if (!(await this.resolvesInside(container, target))) {
      throw new WorkspaceError(
        `the ${mode} container ${container} resolves outside the swarm directory ${this.swarmDir}`,
      );
    }

    const { parentTopLevel, mainRepoRoot, headSha } = await repositoryWithHead(parentCwd, mode);
    const repoRoot = mode === "share" ? mainRepoRoot : parentTopLevel;
    // A retried name finds the workspace of an earlier call here. That workspace is not this
    // call's to delete when the Git command below fails, so only a target this call creates is
    // ever removed.
    const existed = await exists(target);
    const record: WorkspaceRecord = {
      mode,
      path: target,
      managed: true,
      cleanupPending: false,
      repoRoot,
    };
    if (!existed) await planned?.(record);
    await mkdir(container, { recursive: true });
    try {
      if (mode === "share") {
        await git(mainRepoRoot, ["worktree", "add", "--detach", target, headSha]);
      } else {
        await git(parentTopLevel, ["clone", "--local", parentTopLevel, target]);
        let originUrl: string | null = null;
        try {
          const upstream = (
            await git(parentTopLevel, ["remote", "get-url", "origin"])
          ).stdout.trim();
          if (upstream.length > 0) originUrl = upstream;
        } catch {
          // No upstream origin on parent repo.
        }
        if (originUrl !== null) {
          await git(target, ["remote", "set-url", "origin", originUrl]);
        } else {
          await git(target, ["remote", "remove", "origin"]).catch(() => undefined);
        }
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

    const warnings: string[] = [];
    try {
      const dirtyLines = (await git(parentTopLevel, ["status", "--porcelain"])).stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      if (dirtyLines.length > 0) {
        warnings.push(
          `workspace "${workerName}" (${mode}): parent tree has ${dirtyLines.length} uncommitted change(s); worker sees HEAD only`,
        );
      }
    } catch {
      // Non-fatal: failing to inspect parent status must not abort a healthy workspace prepare.
    }

    return { record, warnings };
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
    if (!(await this.resolvesInside(container, target))) return { status: "noop" };

    if (record.mode === "share") {
      if (record.repoRoot === null) return { status: "noop" };
      try {
        // The repository recorded at prepare time runs the command: the worktree itself can be
        // missing or broken exactly when cleanup runs.
        await git(record.repoRoot, ["worktree", "remove", "--force", target]);
        await git(record.repoRoot, ["worktree", "prune"]);
        return { status: "cleaned" };
      } catch (error) {
        // With its repository gone there is no registration left to remove, only the directory.
        const { repoRoot } = record;
        if (
          !(await exists(path.join(repoRoot, ".git"))) &&
          !(await exists(path.join(repoRoot, "HEAD")))
        ) {
          return this.remove(workerName, target);
        }
        // Its repository forgot it (replaced at the same path, or its registration removed): only
        // the directory is left, and only one proven to be this repository's worktree is removed.
        if (await orphanedWorktree(repoRoot, target)) {
          const removed = await this.remove(workerName, target);
          await git(repoRoot, ["worktree", "prune"]).catch(() => undefined);
          return removed;
        }
        if (!(await exists(target))) {
          try {
            await git(record.repoRoot, ["worktree", "prune"]);
            return { status: "cleaned" };
          } catch (pruneError) {
            return {
              status: "cleanup_pending",
              warning: this.pendingWarning(workerName, target, pruneError),
            };
          }
        }
        return {
          status: "cleanup_pending",
          warning: this.pendingWarning(workerName, target, error),
        };
      }
    }

    return this.remove(workerName, target);
  }

  private async remove(workerName: string, target: string): Promise<CleanupResult> {
    try {
      await rm(target, { recursive: true, force: true });
      return { status: "cleaned" };
    } catch (error) {
      return { status: "cleanup_pending", warning: this.pendingWarning(workerName, target, error) };
    }
  }

  /**
   * The lexical checks cannot see a symlinked container, which a recursive delete would follow out
   * of the swarm directory. A parent that does not resolve holds nothing to delete.
   */
  private async resolvesInside(container: string, target: string): Promise<boolean> {
    let parent: string;
    let root: string;
    try {
      parent = await realpath(path.dirname(target));
      root = await realpath(this.swarmDir);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    const expected = path.join(root, path.basename(container));
    return parent === expected || within(expected, parent);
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
    if (!within(container, target) || !(await this.resolvesInside(container, target))) return;
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
    if (mode === "share") await git(repoRoot, ["worktree", "prune"]).catch(() => undefined);
  }
}
