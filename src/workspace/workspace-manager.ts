/** Stub for the RED commit: the shapes the workspace tests need, with no behavior yet. */

export type WorkspaceMode = "inherit" | "share" | "branch";

export interface WorkspaceRecord {
  mode: WorkspaceMode;
  path: string;
  managed: boolean;
  cleanupPending: boolean;
  repoRoot: string | null;
}

export type CleanupResult =
  | { status: "noop" }
  | { status: "cleaned" }
  | { status: "cleanup_pending"; warning: string };

export interface WorkspaceManagerOptions {
  swarmDir: string;
}

/** A workspace request or Git command that could not be satisfied. */
export class WorkspaceError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "WorkspaceError";
  }
}

export class WorkspaceManager {
  constructor(options: WorkspaceManagerOptions) {
    void options.swarmDir;
  }

  async prepare(
    _workerName: string,
    _mode: WorkspaceMode,
    _parentCwd: string,
  ): Promise<WorkspaceRecord> {
    throw new Error("WorkspaceManager.prepare is not implemented");
  }

  async cleanup(_workerName: string, _record: WorkspaceRecord): Promise<CleanupResult> {
    throw new Error("WorkspaceManager.cleanup is not implemented");
  }
}
