import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { WorkspaceManager } from "../../src/workspace/workspace-manager.ts";
import { awaitSilentNotice, worktrees } from "../runtime/spawn-fixture.ts";
import { prepare } from "../workspace/fixture.ts";
import {
  coordinator,
  createExtensionHarness,
  type ExtensionInstance,
  fauxAssistantMessage,
  member,
  type ParsedStatus,
  parsePosts,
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

/** A directory that is gone is told from one that is broken: absence is exactly `ENOENT`. */
const assertGone = async (target: string): Promise<void> => {
  await assert.rejects(stat(target), { code: "ENOENT" });
};

/** A directory's entries, without the owner claim that exists only while a session holds it. */
const listing = async (directory: string): Promise<string[]> =>
  (await readdir(directory)).filter((name) => !name.startsWith("owner.")).sort();

const status = async (instance: ExtensionInstance): Promise<ParsedStatus> =>
  parseStatus(await instance.call("swarm", { action: "status" }));

const writePlan = (swarmDir: string): Promise<void> =>
  writeFile(path.join(swarmDir, "plan.json"), '{"goal":{"title":"T","line":"L"}}\n');

test("a quit removes the whole swarm session directory", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start({ mode: "tui" });
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await writePlan(harness.swarmDir);

  const before = await listing(harness.swarmDir);
  for (const name of ["roster.json", "board.jsonl", "plan.json", "sessions"]) {
    assert.ok(before.includes(name), `the fixture is missing ${name}`);
  }
  assert.ok(
    (await readdir(path.join(harness.swarmDir, "sessions"))).some((name) =>
      name.endsWith(".jsonl"),
    ),
    "no worker transcript was written",
  );

  await instance.emit("session_shutdown", { reason: "quit" });

  // The directory itself is gone, so no child of it could survive the quit.
  await assertGone(harness.swarmDir);
  await assertGone(path.join(harness.swarmDir, "roster.json"));
  assert.ok((await stat(harness.base)).isDirectory());
  // The teardown reached its last step: a close that stopped at the removal would never clear the
  // widget.
  assert.deepEqual(instance.uiCalls.setWidget.at(-1), ["swarm", undefined]);
});

test("debug: true in pi-swarm.json keeps the swarm session directory on quit", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeFile(path.join(harness.agentDir, "pi-swarm.json"), JSON.stringify({ debug: true }));
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start({ mode: "tui" });
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await writePlan(harness.swarmDir);

  await instance.emit("session_shutdown", { reason: "quit" });

  const kept = await listing(harness.swarmDir);
  for (const name of ["roster.json", "board.jsonl", "plan.json", "sessions"]) {
    assert.ok(kept.includes(name), `debug quit removed ${name}`);
  }
  assert.equal(row(await readRoster(harness.swarmDir), "w1").status, "stopped");
  assert.equal(
    (await readdir(harness.swarmDir)).some((name) => name.startsWith("owner.")),
    false,
    "owner claim should be released on debug quit",
  );
  assert.deepEqual(instance.uiCalls.setWidget.at(-1), ["swarm", undefined]);
});

test("a reload, new, resume, or fork shutdown keeps the session directory until the next quit removes it", async (t) => {
  for (const reason of ["reload", "new", "resume", "fork"]) {
    const harness = await createExtensionHarness();
    t.after(harness.cleanup);
    harness.respond([fauxAssistantMessage("acknowledged")]);
    const instance = await harness.start();
    await instance.call("swarm", {
      action: "add",
      name: "w1",
      brief: "work",
      model: harness.modelRef,
    });
    await harness.sessionFor("w1").waitForIdle();
    await writePlan(harness.swarmDir);
    const board = await readFile(path.join(harness.swarmDir, "board.jsonl"), "utf8");
    const sessions = await listing(path.join(harness.swarmDir, "sessions"));

    await instance.emit("session_shutdown", { reason });

    const kept = await listing(harness.swarmDir);
    for (const name of ["roster.json", "board.jsonl", "plan.json", "sessions"]) {
      assert.ok(kept.includes(name), `the ${reason} shutdown removed ${name}`);
    }
    assert.equal(await readFile(path.join(harness.swarmDir, "board.jsonl"), "utf8"), board);
    assert.deepEqual(await listing(path.join(harness.swarmDir, "sessions")), sessions);
    const document = await readRoster(harness.swarmDir);
    assert.deepEqual(
      document.members.map((entry) => entry.name),
      ["coordinator", "w1"],
      `the ${reason} shutdown rewrote the roster rows`,
    );
    assert.equal(row(document, "w1").status, "stopped");

    // The quit of the session the reload or the switch re-mounted is the removal this plan adds.
    const next = await harness.start({ sessionId: harness.sessionId });
    await next.emit("session_shutdown", { reason: "quit" });

    await assertGone(harness.swarmDir);
    await assertGone(path.join(harness.swarmDir, "roster.json"));
  }
});

test("a quit prunes a managed share worktree and removes the directory", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const share = await prepare(manager, "w1", "share", harness.repo);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: "w1.jsonl", workspaceRecord: share }),
  ]);
  const instance = await harness.start();

  assert.ok((await stat(share.path)).isDirectory());
  assert.deepEqual(await worktrees(harness.repo), [share.path]);

  await instance.emit("session_shutdown", { reason: "quit" });

  // The roster was the only record of this path, so the worktree a quit must prune is gone
  // exactly when the directory that records it is.
  await assertGone(share.path);
  assert.deepEqual(await worktrees(harness.repo), []);
  await assertGone(harness.swarmDir);
});

test("a locked workspace keeps the directory and a later quit removes it", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const share = await prepare(manager, "w1", "share", harness.repo);
  await git(harness.repo, ["worktree", "lock", share.path]);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: "w1.jsonl", workspaceRecord: share }),
  ]);
  const first = await harness.start();
  const before = await listing(harness.swarmDir);
  const pending = row(await readRoster(harness.swarmDir), "w1");

  await first.emit("session_shutdown", { reason: "quit" });

  assert.deepEqual(await listing(harness.swarmDir), before);
  const kept = row(await readRoster(harness.swarmDir), "w1");
  assert.equal(kept.status, "killed");
  assert.deepEqual(kept.workspaceRecord, { ...pending.workspaceRecord, cleanupPending: true });
  assert.ok((await stat(share.path)).isDirectory());
  assert.deepEqual(await worktrees(harness.repo), [share.path]);

  await git(harness.repo, ["worktree", "unlock", share.path]);
  const second = await harness.start({ sessionId: harness.sessionId });
  await second.emit("session_shutdown", { reason: "quit" });

  await assertGone(share.path);
  assert.deepEqual(await worktrees(harness.repo), []);
  await assertGone(harness.swarmDir);
});

test("a quit removes only this session's own swarm directory", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const sibling = path.join(harness.agentDir, "swarm", "other");
  await writeRoster(sibling, "other", [coordinator({ model: harness.modelRef }), member("w9")]);
  const outside = path.join(harness.agentDir, "keep");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "state.txt"), "kept\n");
  const siblingRoster = path.join(sibling, "roster.json");
  const siblingBytes = await readFile(siblingRoster, "utf8");
  const outsideFile = path.join(outside, "state.txt");
  const outsideBytes = await readFile(outsideFile, "utf8");
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start({ mode: "tui" });
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();

  await instance.emit("session_shutdown", { reason: "quit" });

  await assertGone(harness.swarmDir);
  assert.equal(await readFile(siblingRoster, "utf8"), siblingBytes);
  assert.equal(await readFile(outsideFile, "utf8"), outsideBytes);
  assert.deepEqual(await readdir(sibling), ["roster.json"]);
  assert.ok((await stat(outside)).isDirectory());
  assert.deepEqual(instance.uiCalls.notify, []);
});

test("a failing workspace removal keeps the directory without failing the quit, and a later quit removes it", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const orphan = path.join(harness.swarmDir, "worktrees", "w1");
  const otherRepo = path.join(harness.base, "other-repo");
  await mkdir(orphan, { recursive: true });
  await mkdir(otherRepo, { recursive: true });
  await initRepo(otherRepo);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", {
      state: "stopped",
      sessionFile: "w1.jsonl",
      workspaceRecord: {
        mode: "share",
        path: orphan,
        managed: true,
        cleanupPending: false,
        repoRoot: otherRepo,
      },
    }),
  ]);
  const instance = await harness.start({ mode: "tui" });
  const before = await listing(harness.swarmDir);

  // The row's repoRoot never registered the directory, so the removal fails without throwing.
  await instance.emit("session_shutdown", { reason: "quit" });

  assert.deepEqual(await listing(harness.swarmDir), before);
  const kept = row(await readRoster(harness.swarmDir), "w1");
  assert.equal(kept.status, "killed");
  assert.deepEqual(kept.workspaceRecord, {
    mode: "share",
    path: orphan,
    managed: true,
    cleanupPending: true,
    repoRoot: otherRepo,
  });
  assert.ok((await stat(orphan)).isDirectory());
  assert.deepEqual(instance.uiCalls.notify, []);
  assert.deepEqual(instance.uiCalls.setWidget.at(-1), ["swarm", undefined]);

  // The obstacle is gone: the next quit prunes it instead of reporting it pending, and a
  // swallowed failure is never permanent.
  await rm(orphan, { recursive: true, force: true });
  const second = await harness.start({ sessionId: harness.sessionId });
  await second.emit("session_shutdown", { reason: "quit" });

  await assertGone(harness.swarmDir);
});

test("a reload keeps the session directory the next start restores, and its quit removes it", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const first = await harness.start();
  await first.call("swarm", { action: "add", name: "w1", brief: "work", model: harness.modelRef });
  await harness.sessionFor("w1").waitForIdle();
  await awaitSilentNotice(harness.swarmDir, "w1");
  await first.call("swarm", { action: "title", title: "T" });

  await first.emit("session_shutdown", { reason: "reload" });
  const second = await harness.start({ sessionId: harness.sessionId });

  const restored = await status(second);
  assert.equal(restored.title, "T");
  assert.equal(restored.members.find((entry) => entry.name === "w1")?.state, "stopped");
  const posts = parsePosts(await second.call("read_board", {}));
  assert.deepEqual(
    posts.posts.map((post) => [post.seq, post.member]),
    [
      [1, "coordinator"],
      [2, "w1"],
    ],
  );
  assert.equal(posts.posts[0]?.text, "@w1 work");
  assert.equal(harness.sessionsFor("w1").length, 1);
  assert.match(await readFile(path.join(harness.swarmDir, "board.jsonl"), "utf8"), /@w1 work/);

  // The state a reload kept goes when the process ends, which is the half this plan adds.
  await second.emit("session_shutdown", { reason: "quit" });

  await assertGone(harness.swarmDir);
});

test("a worktree a kill already pruned does not keep the directory", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
    workspace: "share",
  });
  await harness.sessionFor("w1").waitForIdle();
  await instance.call("swarm", { action: "kill", name: "w1" });

  const killed = row(await readRoster(harness.swarmDir), "w1");
  const target = killed.workspaceRecord?.path;
  assert.ok(target !== undefined, "the killed row lost its workspace record");
  await assertGone(target);
  assert.deepEqual(await worktrees(harness.repo), []);
  assert.equal(killed.status, "killed");
  assert.equal(killed.workspaceRecord?.cleanupPending, false);

  await instance.emit("session_shutdown", { reason: "quit" });

  await assertGone(harness.swarmDir);
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("a pending workspace behind an already-removed one still lets the later quit remove both", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const w1 = await prepare(manager, "w1", "share", harness.repo);
  const w2 = await prepare(manager, "w2", "share", harness.repo);
  await git(harness.repo, ["worktree", "lock", w2.path]);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: "w1.jsonl", workspaceRecord: w1 }),
    member("w2", { state: "stopped", sessionFile: "w2.jsonl", workspaceRecord: w2 }),
  ]);
  const first = await harness.start();
  const before = await readRoster(harness.swarmDir);

  await first.emit("session_shutdown", { reason: "quit" });

  assert.ok((await listing(harness.swarmDir)).includes("roster.json"));
  await assertGone(w1.path);
  assert.ok((await stat(w2.path)).isDirectory());
  assert.deepEqual(await worktrees(harness.repo), [w2.path]);
  const kept = await readRoster(harness.swarmDir);
  // F40: the kept directory reopens later, and `w1`'s workspace is gone, so it is not revivable.
  assert.equal(row(kept, "w1").status, "killed");
  assert.deepEqual(row(kept, "w1").workspaceRecord, {
    ...row(before, "w1").workspaceRecord,
    cleanupPending: false,
  });
  assert.equal(row(kept, "w2").status, "killed");
  assert.equal(row(kept, "w2").workspaceRecord?.cleanupPending, true);

  await git(harness.repo, ["worktree", "unlock", w2.path]);
  const second = await harness.start({ sessionId: harness.sessionId, mode: "tui" });
  assert.deepEqual(second.uiCalls.setWidget, []);
  await second.emit("session_shutdown", { reason: "quit" });

  // `w1`'s already-removed record reported nothing, so that quit reached and removed `w2`.
  await assertGone(w1.path);
  await assertGone(w2.path);
  assert.deepEqual(await worktrees(harness.repo), []);
  await assertGone(harness.swarmDir);
});

test("a reload leaves a stopped member's managed workspace in place until the next quit removes the state", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const share = await prepare(manager, "w1", "share", harness.repo);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: "w1.jsonl", workspaceRecord: share }),
  ]);
  const instance = await harness.start();
  const before = await listing(harness.swarmDir);
  const pending = row(await readRoster(harness.swarmDir), "w1");

  await instance.emit("session_shutdown", { reason: "reload" });

  // The worktree is what a stopped member revives into, so a reload must leave it as it is.
  assert.ok((await stat(share.path)).isDirectory());
  assert.deepEqual(await worktrees(harness.repo), [share.path]);
  const kept = row(await readRoster(harness.swarmDir), "w1");
  assert.equal(kept.status, pending.status);
  assert.deepEqual(kept.workspaceRecord, pending.workspaceRecord);
  assert.deepEqual(await listing(harness.swarmDir), before);

  // The reload kept the state; the quit of the session it re-mounted removes it.
  const second = await harness.start({ sessionId: harness.sessionId });
  await second.emit("session_shutdown", { reason: "quit" });

  await assertGone(harness.swarmDir);
});

test("a quit removes a branch clone with the directory", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const clone = await prepare(manager, "w1", "branch", harness.repo);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: "w1.jsonl", workspaceRecord: clone }),
  ]);
  const instance = await harness.start();

  assert.ok((await stat(clone.path)).isDirectory());

  await instance.emit("session_shutdown", { reason: "quit" });

  await assertGone(clone.path);
  assert.deepEqual(await worktrees(harness.repo), []);
  await assertGone(harness.swarmDir);
});

test("a quit still prunes a share worktree registration when the worktree folder is already absent", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const share = await prepare(manager, "w1", "share", harness.repo);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: "w1.jsonl", workspaceRecord: share }),
  ]);

  // Simulate external deletion of the worktree directory before quit.
  await rm(share.path, { recursive: true, force: true });
  assert.deepEqual(await worktrees(harness.repo), [share.path]);

  const instance = await harness.start();
  await instance.emit("session_shutdown", { reason: "quit" });

  assert.deepEqual(await worktrees(harness.repo), []);
  await assertGone(harness.swarmDir);
});

test("a partial quit marks dependents of a removed workspace killed and leaves the kept workspace's helper alone (F60)", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await initRepo(harness.repo);
  const manager = new WorkspaceManager({ swarmDir: harness.swarmDir });
  const locked = await prepare(manager, "w1", "share", harness.repo);
  const cleaned = await prepare(manager, "w2", "share", harness.repo);
  await git(harness.repo, ["worktree", "lock", locked.path]);
  const inherit = (target: string) => ({
    mode: "inherit" as const,
    path: target,
    managed: false,
    cleanupPending: false,
    repoRoot: null,
  });
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: "w1.jsonl", workspaceRecord: locked }),
    member("w2", { state: "stopped", sessionFile: "w2.jsonl", workspaceRecord: cleaned }),
    member("h1", {
      state: "stopped",
      status: "stopped",
      spawner: "w2",
      depth: 2,
      sessionFile: "h1.jsonl",
      workspaceRecord: inherit(cleaned.path),
    }),
    member("h2", {
      state: "stopped",
      status: "stopped",
      spawner: "w1",
      depth: 2,
      sessionFile: "h2.jsonl",
      workspaceRecord: inherit(locked.path),
    }),
  ]);
  const instance = await harness.start();

  await instance.emit("session_shutdown", { reason: "quit" });

  assert.ok((await stat(harness.swarmDir)).isDirectory());
  await assertGone(cleaned.path);
  assert.ok((await stat(locked.path)).isDirectory());
  const roster = await readRoster(harness.swarmDir);
  assert.equal(row(roster, "w1").status, "killed");
  assert.equal(row(roster, "w1").workspaceRecord?.cleanupPending, true);
  assert.equal(row(roster, "w2").status, "killed");
  assert.equal(row(roster, "h1").status, "killed");
  assert.equal(row(roster, "h2").status, "stopped");

  await git(harness.repo, ["worktree", "unlock", locked.path]);
  const second = await harness.start({ sessionId: harness.sessionId });
  await second.emit("session_shutdown", { reason: "quit" });
  await assertGone(locked.path);
  await assertGone(harness.swarmDir);
});
