import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  WorkspaceError,
  WorkspaceManager,
  type WorkspaceRecord,
} from "../../src/workspace/workspace-manager.ts";
import {
  createWorkspaceFixture,
  exists,
  git,
  head,
  listDir,
  prepare,
  readText,
  removeTree,
  worktreeEntries,
} from "./fixture.ts";

const recordWith = (over: Partial<WorkspaceRecord>): WorkspaceRecord => ({
  mode: "branch",
  path: "",
  managed: true,
  cleanupPending: false,
  repoRoot: null,
  ...over,
});

test("inherit returns the parent directory verbatim and cleanup is a no-op", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-inherit-")));
  t.after(() => removeTree(base));
  const parentDir = path.join(base, "parent");
  await mkdir(parentDir);
  await writeFile(path.join(parentDir, "keep.txt"), "x");
  const swarmDir = path.join(base, "swarm");
  const manager = new WorkspaceManager({ swarmDir });

  const record = await prepare(manager, "w1", "inherit", parentDir);
  assert.deepEqual(record, {
    mode: "inherit",
    path: parentDir,
    managed: false,
    cleanupPending: false,
    repoRoot: null,
  });
  assert.equal(record.path, parentDir);
  assert.equal(await exists(swarmDir), false);

  assert.deepEqual(await manager.cleanup("w1", record), { status: "noop" });
  assert.equal(await readText(path.join(parentDir, "keep.txt")), "x");
  assert.equal(await exists(swarmDir), false);
});

test("share creates detached worktrees that isolate the parent and siblings", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const a = await prepare(fx.manager, "a", "share", fx.repo);
  const b = await prepare(fx.manager, "b", "share", fx.repo);

  assert.equal(a.path, path.join(fx.swarmDir, "worktrees", "a"));
  assert.equal(b.path, path.join(fx.swarmDir, "worktrees", "b"));
  for (const record of [a, b]) {
    assert.deepEqual(
      {
        mode: record.mode,
        managed: record.managed,
        repoRoot: record.repoRoot,
        cleanupPending: record.cleanupPending,
      },
      { mode: "share", managed: true, repoRoot: fx.repo, cleanupPending: false },
    );
  }

  await Promise.all([
    writeFile(path.join(a.path, "file.txt"), "a"),
    writeFile(path.join(a.path, "new-a.txt"), "a"),
    writeFile(path.join(b.path, "file.txt"), "b"),
  ]);

  const entries = await worktreeEntries(fx.repo);
  assert.deepEqual(entries.map((entry) => entry.path).sort(), [fx.repo, a.path, b.path].sort());
  for (const workspace of [a.path, b.path]) {
    const entry = entries.find((candidate) => candidate.path === workspace);
    assert.ok(entry, `no worktree entry for ${workspace}`);
    assert.equal(entry.detached, true);
    assert.equal(entry.branch, undefined);
    assert.equal(entry.head, fx.head);
  }
  assert.equal(await head(a.path), fx.head);
  assert.equal(await head(b.path), fx.head);
  assert.equal(await readText(path.join(fx.repo, "file.txt")), "base");
  assert.equal(await readText(path.join(a.path, "file.txt")), "a");
  assert.equal(await readText(path.join(b.path, "file.txt")), "b");
  assert.equal(await exists(path.join(b.path, "new-a.txt")), false);
});

test("branch clones a repository isolated from the parent and siblings", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const s = await prepare(fx.manager, "s", "share", fx.repo);
  const c = await prepare(fx.manager, "c", "branch", fx.repo);

  assert.equal(c.path, path.join(fx.swarmDir, "clones", "c"));
  assert.deepEqual(
    { mode: c.mode, managed: c.managed, repoRoot: c.repoRoot, cleanupPending: c.cleanupPending },
    { mode: "branch", managed: true, repoRoot: fx.repo, cleanupPending: false },
  );
  assert.equal(await head(c.path), fx.head);

  await Promise.all([
    writeFile(path.join(c.path, "file.txt"), "c"),
    writeFile(path.join(c.path, "new-c.txt"), "c"),
    writeFile(path.join(s.path, "file.txt"), "s"),
  ]);
  await git(c.path, ["add", "-A"]);
  await git(c.path, ["commit", "--quiet", "-m", "worker c"]);

  const cloneHead = await head(c.path);
  assert.equal(await git(c.path, ["log", "-1", "--format=%s"]), "worker c");
  assert.equal(await git(c.path, ["rev-parse", `${cloneHead}^`]), fx.head);
  assert.equal(await head(fx.repo), fx.head);
  assert.equal(await readText(path.join(fx.repo, "file.txt")), "base");
  assert.equal(await exists(path.join(fx.repo, "new-c.txt")), false);
  assert.equal(await readText(path.join(s.path, "file.txt")), "s");
  assert.equal(await exists(path.join(s.path, "new-c.txt")), false);
});

test("a non-git directory rejects both managed modes and creates nothing", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-nongit-")));
  t.after(() => removeTree(base));
  const dir = path.join(base, "plain");
  await mkdir(dir);
  await writeFile(path.join(dir, "note.txt"), "note");
  const swarmDir = path.join(base, "swarm");
  const manager = new WorkspaceManager({ swarmDir });

  const notGit = { name: "WorkspaceError", message: /Git repository[\s\S]*inherit/ };
  await assert.rejects(prepare(manager, "s", "share", dir), notGit);
  await assert.rejects(prepare(manager, "b", "branch", dir), notGit);
  assert.equal(await exists(swarmDir), false);
  assert.deepEqual(await listDir(dir), ["note.txt"]);
});

test("an unborn HEAD rejects both managed modes and leaves no worktree", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-unborn-")));
  t.after(() => removeTree(base));
  const repo = path.join(base, "empty");
  await mkdir(repo);
  await git(repo, ["init", "--quiet", "--initial-branch=main"]);
  const swarmDir = path.join(base, "swarm");
  const manager = new WorkspaceManager({ swarmDir });

  const noCommit = { name: "WorkspaceError", message: /commit[\s\S]*inherit/ };
  await assert.rejects(prepare(manager, "s", "share", repo), noCommit);
  await assert.rejects(prepare(manager, "b", "branch", repo), noCommit);
  assert.equal(await exists(swarmDir), false);
  assert.deepEqual(
    (await worktreeEntries(repo)).map((entry) => entry.path),
    [repo],
  );
});

test("share cleanup removes the worktree, its registration, and uncommitted state", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const a = await prepare(fx.manager, "a", "share", fx.repo);
  const b = await prepare(fx.manager, "b", "share", fx.repo);
  await writeFile(path.join(a.path, "uncommitted.txt"), "dirty");

  assert.deepEqual(await fx.manager.cleanup("a", a), { status: "cleaned" });
  assert.deepEqual(
    (await worktreeEntries(fx.repo)).map((entry) => entry.path).sort(),
    [fx.repo, b.path].sort(),
  );

  assert.deepEqual(await fx.manager.cleanup("b", b), { status: "cleaned" });
  assert.deepEqual(
    (await worktreeEntries(fx.repo)).map((entry) => entry.path),
    [fx.repo],
  );
  assert.equal(await exists(path.join(fx.swarmDir, "worktrees", "a")), false);
  assert.equal(await exists(path.join(fx.swarmDir, "worktrees", "b")), false);
  assert.equal(await head(fx.repo), fx.head);
  assert.equal(await readText(path.join(fx.repo, "file.txt")), "base");
});

test("branch cleanup removes the clone and leaves the repository alone", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const c = await prepare(fx.manager, "c", "branch", fx.repo);
  await writeFile(path.join(c.path, "scratch.txt"), "scratch");

  assert.deepEqual(await fx.manager.cleanup("c", c), { status: "cleaned" });
  assert.equal(await exists(c.path), false);
  assert.equal(await head(fx.repo), fx.head);
  assert.equal(await readText(path.join(fx.repo, "file.txt")), "base");
});

test("cleanup refuses every path it does not own", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-refuse-")));
  t.after(() => removeTree(base));
  const swarmDir = path.join(base, "swarm");
  await mkdir(path.join(swarmDir, "worktrees", "keep"), { recursive: true });
  await mkdir(path.join(swarmDir, "clones", "keep"), { recursive: true });
  await writeFile(path.join(swarmDir, "worktrees", "keep", "keep.txt"), "keep");
  await writeFile(path.join(swarmDir, "clones", "keep", "keep.txt"), "keep");
  const outside = path.join(base, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret.txt"), "secret");
  const manager = new WorkspaceManager({ swarmDir });

  const records = [
    recordWith({ mode: "inherit", managed: false, path: outside }),
    recordWith({ path: outside }),
    recordWith({ path: path.join(swarmDir, "..", "outside") }),
    recordWith({ path: path.join(swarmDir, "worktrees", "keep") }),
    recordWith({ mode: "share", path: path.join(swarmDir, "worktrees"), repoRoot: base }),
  ];
  for (const record of records) {
    assert.deepEqual(await manager.cleanup("w", record), { status: "noop" });
  }

  assert.equal(await readText(path.join(outside, "secret.txt")), "secret");
  assert.equal(await readText(path.join(swarmDir, "worktrees", "keep", "keep.txt")), "keep");
  assert.equal(await readText(path.join(swarmDir, "clones", "keep", "keep.txt")), "keep");
  assert.deepEqual(await listDir(swarmDir), ["clones", "worktrees"]);
});

test("a failed clone removal returns cleanup_pending with a warning", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root removes a read-only directory, so the removal cannot fail");
    return;
  }
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const stuck = await prepare(fx.manager, "stuck", "branch", fx.repo);
  // Node's recursive rm rejects on the first failing entry while its siblings are still being
  // removed, so a file is only certain to survive when it is the directory's one entry.
  for (const entry of await listDir(stuck.path)) await removeTree(path.join(stuck.path, entry));
  await writeFile(path.join(stuck.path, "keep.txt"), "keep");
  await chmod(stuck.path, 0o500);
  try {
    const result = await fx.manager.cleanup("stuck", stuck);
    assert.equal(result.status, "cleanup_pending");
    const warning = result.status === "cleanup_pending" ? result.warning : "";
    assert.match(warning, /stuck/);
    assert.ok(warning.includes(stuck.path), `warning does not name ${stuck.path}: ${warning}`);
  } finally {
    await chmod(stuck.path, 0o700);
  }

  assert.equal(await readText(path.join(stuck.path, "keep.txt")), "keep");
});

test("a failed worktree removal returns cleanup_pending with a warning", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-pending-")));
  t.after(() => removeTree(base));
  const swarmDir = path.join(base, "swarm");
  const gone = path.join(swarmDir, "worktrees", "gone");
  await mkdir(gone, { recursive: true });
  await writeFile(path.join(gone, "keep.txt"), "keep");
  // A real repository that never registered this directory, so Git refuses the removal.
  const otherRepo = path.join(base, "other-repo");
  await mkdir(otherRepo);
  await git(otherRepo, ["init", "--quiet"]);
  const manager = new WorkspaceManager({ swarmDir });

  const result = await manager.cleanup(
    "gone",
    recordWith({ mode: "share", path: gone, repoRoot: otherRepo }),
  );

  assert.equal(result.status, "cleanup_pending");
  const warning = result.status === "cleanup_pending" ? result.warning : "";
  assert.match(warning, /gone/);
  assert.ok(warning.includes(gone), `warning does not name ${gone}: ${warning}`);
  assert.equal(await readText(path.join(gone, "keep.txt")), "keep");
});

test("a worker name that escapes its container is rejected before anything is created", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  await assert.rejects(prepare(fx.manager, "../escape", "share", fx.repo), WorkspaceError);
  await assert.rejects(
    prepare(fx.manager, path.join(fx.base, "abs-clone"), "branch", fx.repo),
    (error: unknown) => error instanceof WorkspaceError && error.message.includes("abs-clone"),
  );

  assert.equal(await exists(fx.swarmDir), false);
  assert.equal(await exists(path.join(fx.swarmDir, "escape")), false);
  assert.equal(await exists(path.join(fx.base, "abs-clone")), false);
});

test("a repeated worker name keeps the existing workspace when prepare fails", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const shared = await prepare(fx.manager, "dup", "share", fx.repo);
  const cloned = await prepare(fx.manager, "dup", "branch", fx.repo);
  await writeFile(path.join(shared.path, "uncommitted.txt"), "worker work");
  await writeFile(path.join(cloned.path, "uncommitted.txt"), "worker work");

  await assert.rejects(prepare(fx.manager, "dup", "share", fx.repo), WorkspaceError);
  await assert.rejects(prepare(fx.manager, "dup", "branch", fx.repo), WorkspaceError);

  assert.equal(await readText(path.join(shared.path, "uncommitted.txt")), "worker work");
  assert.equal(await readText(path.join(cloned.path, "uncommitted.txt")), "worker work");
  assert.deepEqual(
    (await worktreeEntries(fx.repo)).map((entry) => entry.path).sort(),
    [fx.repo, shared.path].sort(),
  );
});

test("share helper spawned from a linked worktree records main repoRoot and survives spawner cleanup", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const spawner = await prepare(fx.manager, "w1", "share", fx.repo);
  await writeFile(path.join(spawner.path, "file.txt"), "from spawner");
  await git(spawner.path, ["add", "-A"]);
  await git(spawner.path, ["commit", "--quiet", "-m", "spawner commit"]);
  const spawnerHead = await head(spawner.path);

  const shareHelper = await prepare(fx.manager, "h1", "share", spawner.path);
  const branchHelper = await prepare(fx.manager, "h2", "branch", spawner.path);

  // Share helpers record the main repository root (A3) while still checking out the spawner's HEAD.
  assert.equal(shareHelper.repoRoot, fx.repo);
  assert.equal(await head(shareHelper.path), spawnerHead);
  assert.equal(await readText(path.join(shareHelper.path, "file.txt")), "from spawner");
  // Branch helpers keep parentTopLevel as repoRoot and inherit spawner commits.
  assert.equal(branchHelper.repoRoot, spawner.path);
  assert.equal(await head(branchHelper.path), spawnerHead);

  // Killing/cleaning spawner BEFORE helper must not break helper share cleanup.
  assert.deepEqual(await fx.manager.cleanup("w1", spawner), { status: "cleaned" });
  assert.equal(await exists(spawner.path), false);
  assert.deepEqual(await fx.manager.cleanup("h1", shareHelper), { status: "cleaned" });
  assert.equal(await exists(shareHelper.path), false);
  assert.deepEqual(await fx.manager.cleanup("h2", branchHelper), { status: "cleaned" });
  assert.deepEqual(
    (await worktreeEntries(fx.repo)).map((entry) => entry.path),
    [fx.repo],
  );
});

test("share cleanup prunes stale worktree registration even when the folder is already gone", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const share = await prepare(fx.manager, "gone-dir", "share", fx.repo);
  await removeTree(share.path);
  assert.equal(await exists(share.path), false);

  const cleaned = await fx.manager.cleanup("gone-dir", share);
  assert.deepEqual(cleaned, { status: "cleaned" });
  assert.deepEqual(
    (await worktreeEntries(fx.repo)).map((entry) => entry.path),
    [fx.repo],
  );
});

test("branch workspace preserves upstream origin when present and removes origin when absent", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  // Clean repo without origin -> cloned worker has no origin remote.
  const noOriginClone = await prepare(fx.manager, "no-origin", "branch", fx.repo);
  assert.equal(await git(noOriginClone.path, ["remote"]), "");

  // Repo with upstream origin -> cloned worker points origin to that upstream, not fx.repo.
  const upstreamUrl = path.join(fx.base, "upstream.git");
  await git(fx.base, ["init", "--bare", "--quiet", upstreamUrl]);
  await git(fx.repo, ["remote", "add", "origin", upstreamUrl]);
  const withOriginClone = await prepare(fx.manager, "with-origin", "branch", fx.repo);
  assert.equal(await git(withOriginClone.path, ["remote", "get-url", "origin"]), upstreamUrl);
});

test("prepareWithWarnings reports dirty parent tree without altering WorkspaceRecord", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);

  const clean = await fx.manager.prepareWithWarnings("clean", "share", fx.repo);
  assert.deepEqual(clean.warnings, []);

  await writeFile(path.join(fx.repo, "file.txt"), "modified");
  await writeFile(path.join(fx.repo, "untracked.txt"), "new");

  const dirtyShare = await fx.manager.prepareWithWarnings("dirty-s", "share", fx.repo);
  const dirtyBranch = await fx.manager.prepareWithWarnings("dirty-b", "branch", fx.repo);

  assert.equal(dirtyShare.warnings.length, 1);
  assert.match(dirtyShare.warnings[0], /2 uncommitted change\(s\); worker sees HEAD only/);
  assert.equal(dirtyBranch.warnings.length, 1);
  assert.match(dirtyBranch.warnings[0], /2 uncommitted change\(s\); worker sees HEAD only/);
  assert.deepEqual(Object.keys(dirtyShare.record).sort(), [
    "cleanupPending",
    "managed",
    "mode",
    "path",
    "repoRoot",
  ]);
});

test("a share helper of a removed clone, and one of a deleted repository, are still cleaned", async (t) => {
  const fx = await createWorkspaceFixture();
  t.after(fx.cleanup);
  const spawner = await prepare(fx.manager, "s", "branch", fx.repo);
  const helper = await prepare(fx.manager, "h", "share", spawner.path);

  assert.deepEqual(await fx.manager.cleanup("s", spawner), { status: "cleaned" });
  assert.deepEqual(await fx.manager.cleanup("h", helper), { status: "cleaned" });
  assert.equal(await exists(helper.path), false);

  const orphan = await prepare(fx.manager, "o", "share", fx.repo);
  await removeTree(fx.repo);
  assert.deepEqual(await fx.manager.cleanup("o", orphan), { status: "cleaned" });
  assert.equal(await exists(orphan.path), false);
});

test("a container symlinked out of the swarm directory deletes nothing", async (t) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-symlink-")));
  t.after(() => removeTree(base));
  const swarmDir = path.join(base, "swarm");
  const outside = path.join(base, "outside");
  await mkdir(path.join(outside, "w1"), { recursive: true });
  await writeFile(path.join(outside, "w1", "keep.txt"), "keep");
  await mkdir(swarmDir);
  await symlink(outside, path.join(swarmDir, "clones"));
  const manager = new WorkspaceManager({ swarmDir });

  const result = await manager.cleanup(
    "w1",
    recordWith({ path: path.join(swarmDir, "clones", "w1") }),
  );

  assert.deepEqual(result, { status: "noop" });
  assert.equal(await readText(path.join(outside, "w1", "keep.txt")), "keep");
});

test("a share or branch container symlinked out of the swarm directory creates nothing (F38)", async (t) => {
  const fixture = await createWorkspaceFixture();
  t.after(fixture.cleanup);
  const outside = path.join(fixture.base, "outside");
  await mkdir(path.join(outside, "worktrees"), { recursive: true });
  await mkdir(path.join(outside, "clones"), { recursive: true });
  await mkdir(fixture.swarmDir);
  await symlink(path.join(outside, "worktrees"), path.join(fixture.swarmDir, "worktrees"));
  await symlink(path.join(outside, "clones"), path.join(fixture.swarmDir, "clones"));

  for (const [mode, container] of [
    ["share", "worktrees"],
    ["branch", "clones"],
  ] as const) {
    let planned = false;
    await assert.rejects(
      fixture.manager.prepareWithWarnings(`w-${mode}`, mode, fixture.repo, async () => {
        planned = true;
      }),
      WorkspaceError,
    );
    assert.equal(planned, false);
    assert.deepEqual(await listDir(path.join(outside, container)), []);
  }
  assert.deepEqual(
    (await worktreeEntries(fixture.repo)).map((entry) => entry.path),
    [fixture.repo],
  );
});

test("a share worktree its replaced repository no longer lists is removed (F45)", async (t) => {
  const fixture = await createWorkspaceFixture();
  t.after(fixture.cleanup);
  const record = await prepare(fixture.manager, "w1", "share", fixture.repo);
  await removeTree(fixture.repo);
  await mkdir(fixture.repo);
  await git(fixture.repo, ["init", "--quiet", "--initial-branch=main"]);

  const result = await fixture.manager.cleanup("w1", record);

  assert.deepEqual(result, { status: "cleaned" });
  assert.equal(await exists(record.path), false);
});

test("a share worktree whose registration was removed is removed (F45)", async (t) => {
  const fixture = await createWorkspaceFixture();
  t.after(fixture.cleanup);
  const record = await prepare(fixture.manager, "w1", "share", fixture.repo);
  await removeTree(path.join(fixture.repo, ".git", "worktrees"));

  const result = await fixture.manager.cleanup("w1", record);

  assert.deepEqual(result, { status: "cleaned" });
  assert.equal(await exists(record.path), false);
});

test("a share worktree its repository still lists but cannot remove stays pending (F45)", async (t) => {
  const fixture = await createWorkspaceFixture();
  t.after(fixture.cleanup);
  const record = await prepare(fixture.manager, "w1", "share", fixture.repo);
  await git(fixture.repo, ["worktree", "lock", record.path]);

  const result = await fixture.manager.cleanup("w1", record);

  assert.equal(result.status, "cleanup_pending");
  assert.equal(await exists(record.path), true);
});
