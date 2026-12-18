import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { WorkspaceManager } from "../../src/workspace/workspace-manager.ts";
import { worktrees } from "../runtime/spawn-fixture.ts";
import { prepare } from "../workspace/fixture.ts";
import {
  coordinator,
  createExtensionHarness,
  type ExtensionInstance,
  member,
  type ParsedStatus,
  parseStatus,
  writeRoster,
} from "./fixture.ts";

interface WorkspaceRecordView {
  mode: string;
  path: string;
  managed: boolean;
  cleanupPending: boolean;
  repoRoot: string | null;
}

interface RosterRowView {
  name: string;
  status: string;
  sessionFile: string | null;
  workspaceRecord: WorkspaceRecordView | null;
}

interface RosterDocumentView {
  title: string | null;
  members: RosterRowView[];
}

/** Runs Git with an explicit working directory: never `process.cwd()`, and the stderr text on failure. */
const git = (cwd: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile("git", [...args], { cwd }, (error, stdout, stderr) => {
      if (error === null) {
        resolve(stdout);
        return;
      }
      reject(new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr.trim()}`));
    });
  });

/**
 * Turn the harness's repository into one a managed workspace can be prepared from: Git needs a
 * commit before `git worktree add` and `git clone --local` can name a HEAD.
 */
const initRepo = async (repo: string): Promise<void> => {
  await git(repo, ["init", "--initial-branch=main"]);
  await git(repo, ["config", "user.email", "pi-swarm-test@example.com"]);
  await git(repo, ["config", "user.name", "pi-swarm test"]);
  await writeFile(path.join(repo, "README.md"), "# repo\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
};

const readRoster = async (swarmDir: string): Promise<RosterDocumentView> =>
  JSON.parse(await readFile(path.join(swarmDir, "roster.json"), "utf8")) as RosterDocumentView;

const row = (document: RosterDocumentView, name: string): RosterRowView => {
  const found = document.members.find((entry) => entry.name === name);
  if (found === undefined) throw new Error(`no roster row for "${name}"`);
  return found;
};

/** A missing workspace is told from a broken one: absence is exactly `ENOENT`. */
const assertAbsent = async (target: string): Promise<void> => {
  await assert.rejects(stat(target), { code: "ENOENT" });
};

const status = async (instance: ExtensionInstance): Promise<ParsedStatus> =>
  parseStatus(await instance.call("swarm", { action: "status" }));

test("an open removes a killed member's pending managed workspace and clears only its flag", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const share = await prepare(manager, "w1", "share", harness.repo);
  const clone = await prepare(manager, "w2", "branch", harness.repo);
  const sessionFile = path.join(harness.base, "w1.jsonl");
  const rosterFile = await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", {
      state: "killed",
      sessionFile,
      workspaceRecord: { ...share, cleanupPending: true },
    }),
    member("w2", { state: "killed", workspaceRecord: { ...clone, cleanupPending: true } }),
    member("w3", {
      state: "killed",
      workspaceRecord: {
        mode: "share",
        path: path.join(harness.swarmDir, "worktrees", "w3"),
        managed: true,
        cleanupPending: false,
        repoRoot: harness.repo,
      },
    }),
  ]);
  const before = JSON.parse(await readFile(rosterFile, "utf8")) as RosterDocumentView;

  const instance = await harness.start({ mode: "tui" });

  await assertAbsent(share.path);
  await assertAbsent(clone.path);
  assert.deepEqual(await worktrees(harness.repo), []);

  const after = await readRoster(harness.swarmDir);
  const w1 = row(after, "w1");
  assert.equal(w1.status, "killed");
  assert.equal(w1.sessionFile, sessionFile);
  assert.deepEqual(w1, {
    ...row(before, "w1"),
    workspaceRecord: { ...share, cleanupPending: false },
  });
  assert.deepEqual(w1.workspaceRecord, {
    mode: "share",
    path: path.join(harness.swarmDir, "worktrees", "w1"),
    managed: true,
    cleanupPending: false,
    repoRoot: harness.repo,
  });
  assert.deepEqual(row(after, "w2"), {
    ...row(before, "w2"),
    workspaceRecord: { ...clone, cleanupPending: false },
  });
  assert.deepEqual(row(after, "w2").workspaceRecord, {
    mode: "branch",
    path: path.join(harness.swarmDir, "clones", "w2"),
    managed: true,
    cleanupPending: false,
    repoRoot: harness.repo,
  });
  // A killed row whose flag was already false is not a pending removal, so no write reaches it.
  assert.deepEqual(row(after, "w3"), row(before, "w3"));
  assert.deepEqual(row(after, "coordinator"), row(before, "coordinator"));

  const reported = await status(instance);
  assert.equal(reported.killedCount, 3);
  assert.deepEqual(
    reported.members.map((entry) => entry.name),
    ["coordinator"],
  );
  // Only killed members are left, so the swarm opens inactive: no widget is mounted.
  assert.deepEqual(instance.uiCalls.setWidget, []);
});

test("a retry that cannot remove the workspace leaves it pending for the next open", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const share = await prepare(manager, "w1", "share", harness.repo);
  await git(harness.repo, ["worktree", "lock", share.path]);
  const sessionFile = path.join(harness.base, "w1.jsonl");
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", {
      state: "killed",
      sessionFile,
      workspaceRecord: { ...share, cleanupPending: true },
    }),
  ]);
  const before = await readRoster(harness.swarmDir);

  const first = await harness.start({ mode: "tui" });

  assert.ok((await stat(share.path)).isDirectory());
  assert.deepEqual(await worktrees(harness.repo), [share.path]);
  const pending = row(await readRoster(harness.swarmDir), "w1");
  assert.equal(pending.status, "killed");
  assert.equal(pending.sessionFile, sessionFile);
  assert.deepEqual(pending, row(before, "w1"));
  // An open that threw would leave the swarm unbound, which an answering status rules out.
  const reported = await status(first);
  assert.equal(reported.killedCount, 1);
  assert.deepEqual(
    reported.members.map((entry) => entry.name),
    ["coordinator"],
  );
  assert.deepEqual(first.uiCalls.setWidget, []);

  await first.emit("session_shutdown", { reason: "reload" });
  await git(harness.repo, ["worktree", "unlock", share.path]);
  await harness.start();

  await assertAbsent(share.path);
  assert.deepEqual(await worktrees(harness.repo), []);
  const cleaned = row(await readRoster(harness.swarmDir), "w1");
  assert.equal(cleaned.status, "killed");
  assert.equal(cleaned.sessionFile, sessionFile);
  assert.deepEqual(cleaned, {
    ...row(before, "w1"),
    workspaceRecord: { ...share, cleanupPending: false },
  });
});

test("a retry never removes a workspace a member that is not killed still owns", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const kept = await prepare(manager, "w1", "share", harness.repo);
  const removed = await prepare(manager, "w2", "share", harness.repo);
  await writeFile(path.join(kept.path, "keep.txt"), "kept");
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", {
      state: "stopped",
      sessionFile: "w1.jsonl",
      workspaceRecord: { ...kept, cleanupPending: true },
    }),
    member("w2", { state: "killed", workspaceRecord: { ...removed, cleanupPending: true } }),
  ]);
  const before = await readRoster(harness.swarmDir);

  const instance = await harness.start();

  assert.equal(await readFile(path.join(kept.path, "keep.txt"), "utf8"), "kept");
  assert.ok((await stat(kept.path)).isDirectory());
  const after = await readRoster(harness.swarmDir);
  assert.equal(row(after, "w1").status, "stopped");
  assert.equal(row(after, "w1").workspaceRecord?.cleanupPending, true);
  assert.deepEqual(row(after, "w1"), row(before, "w1"));
  await assertAbsent(removed.path);
  assert.equal(row(after, "w2").status, "killed");
  assert.equal(row(after, "w2").workspaceRecord?.cleanupPending, false);
  assert.deepEqual(await worktrees(harness.repo), [kept.path]);

  const view = parseStatus(await instance.call("read_board", { status: true }));
  assert.equal(view.members.find((entry) => entry.name === "w1")?.state, "stopped");
  assert.equal(
    view.members.some((entry) => entry.name === "w2"),
    false,
  );
});

test("an open reclaims the workspace and row of a spawn that never dispatched", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const share = await prepare(manager, "w1", "share", harness.repo);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", workspaceRecord: share }),
  ]);

  await harness.start();

  await assertAbsent(share.path);
  assert.deepEqual(await worktrees(harness.repo), []);
  assert.deepEqual(
    (await readRoster(harness.swarmDir)).members.map((entry) => entry.name),
    ["coordinator"],
  );
});
