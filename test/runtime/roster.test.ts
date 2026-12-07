import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { RosterStore } from "../../src/runtime/roster.ts";
import { coordinator, createSwarmFixture, member, readRoster } from "./fixture.ts";

test("durable roster fields round-trip and live states cost 0 disk writes", async () => {
  const fixture = await createSwarmFixture();
  try {
    let changes = 0;
    const store = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "anthropic/claude-sonnet-4",
      onChange: () => {
        changes += 1;
      },
    });
    const workspaceRecord = {
      mode: "share" as const,
      path: path.join(fixture.swarmDir, "worktrees", "w1"),
      managed: true,
      cleanupPending: false,
      repoRoot: "/repo",
    };
    await store.add({ name: "w1", spawner: "coordinator" });
    await store.update("w1", {
      model: "openai/gpt-5",
      sessionFile: "/sessions/w1.jsonl",
      workspaceRecord,
    });
    await store.setTitle("Swarm A");

    const beforeBytes = await readFile(fixture.rosterFile, "utf8");
    const changesBefore = changes;
    store.setLiveState("w1", "working");
    store.setLiveState("w1", "waiting");
    store.setLiveState("coordinator", "working");
    store.setLiveState("coordinator", "waiting");
    assert.equal(changes, changesBefore + 4);
    assert.equal(await readFile(fixture.rosterFile, "utf8"), beforeBytes);

    await store.persistShutdown([{ name: "w1", parkedOn: 4, parkedMode: "anything" }]);

    const document = await readRoster(fixture.rosterFile);
    assert.equal(document.title, "Swarm A");
    assert.deepEqual(
      document.members.map((entry) => entry.name),
      ["coordinator", "w1"],
    );
    const persisted = document.members.find((entry) => entry.name === "w1");
    assert.ok(persisted !== undefined);
    assert.equal(persisted.status, "stopped");
    assert.equal(persisted.model, "openai/gpt-5");
    assert.equal(persisted.sessionFile, "/sessions/w1.jsonl");
    assert.deepEqual(persisted.workspaceRecord, workspaceRecord);
    assert.equal(persisted.parkedOn, 4);
    assert.equal(persisted.parkedMode, "anything");

    const text = await readFile(fixture.rosterFile, "utf8");
    assert.equal(text.includes("readSeq"), false, text);
    assert.equal(text.includes("lastPostSeq"), false, text);
    assert.equal(text.includes('"role"'), false, text);
    assert.equal(text.includes('"channels"'), false, text);

    const reopened = await RosterStore.open({ swarmDir: fixture.swarmDir });
    assert.equal(reopened.title, "Swarm A");
    assert.deepEqual(reopened.members(), store.members());
    assert.deepEqual(reopened.get("w1"), store.get("w1"));
    assert.deepEqual(await readdir(fixture.swarmDir), ["roster.json"]);
  } finally {
    await fixture.cleanup();
  }
});

test("a legacy roster file migrates on open, keeps readSeq, and drops lastPostSeq, role, and channels", async () => {
  const fixture = await createSwarmFixture();
  try {
    await mkdir(fixture.swarmDir, { recursive: true });
    await writeFile(
      fixture.rosterFile,
      `${JSON.stringify(
        {
          title: null,
          members: [
            {
              ...coordinator({ model: "anthropic/claude-sonnet-4" }),
              role: "coordinator",
              channels: ["main"],
              readSeq: 1,
              lastPostSeq: 2,
            },
            {
              ...member("w1", { model: "openai/gpt-5", state: "stopped" }),
              role: "worker",
              channels: ["main", "ops"],
              readSeq: 1,
              lastPostSeq: 2,
              parkedOn: 5,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    const opened = store.get("w1");
    assert.ok(opened !== undefined);
    assert.equal(opened.readSeq, 1);
    assert.equal("lastPostSeq" in opened, false);
    assert.equal("role" in opened, false);
    assert.equal("channels" in opened, false);
    assert.equal(opened.status, "stopped");
    assert.equal(opened.state, "stopped");
    assert.equal(opened.parkedOn, 5);
    assert.equal(opened.parkedMode, "mentions");

    await store.update("w1", { model: "openai/gpt-5-mini" });
    const text = await readFile(fixture.rosterFile, "utf8");
    assert.equal(text.includes("lastPostSeq"), false);
    assert.equal(text.includes('"role"'), false);
    assert.equal(text.includes('"channels"'), false);
  } finally {
    await fixture.cleanup();
  }
});

test("a failed write keeps the previous file and leaves no temporary file", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root ignores directory permissions");
    return;
  }
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.setTitle("First");
    const before = await readFile(fixture.rosterFile);

    await chmod(fixture.swarmDir, 0o500);
    try {
      await assert.rejects(store.setTitle("Second"), Error);
    } finally {
      await chmod(fixture.swarmDir, 0o700);
    }

    assert.deepEqual(await readFile(fixture.rosterFile), before);
    assert.equal((await readRoster(fixture.rosterFile)).title, "First");
    assert.deepEqual(await readdir(fixture.swarmDir), ["roster.json"]);
    assert.equal(store.title, "First");

    await store.setTitle("Second");
    assert.equal((await readRoster(fixture.rosterFile)).title, "Second");
  } finally {
    await chmod(fixture.swarmDir, 0o700).catch(() => undefined);
    await fixture.cleanup();
  }
});

test("a write recreates a removed swarm directory and a failed temporary open keeps the previous roster", async (t) => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "anthropic/claude-sonnet-4",
    });
    await store.setTitle("A");

    await rm(fixture.swarmDir, { recursive: true, force: true });
    await store.setTitle("B");
    assert.deepEqual(await readdir(fixture.swarmDir), ["roster.json"]);
    assert.equal((await readRoster(fixture.rosterFile)).title, "B");
    assert.equal((await RosterStore.open({ swarmDir: fixture.swarmDir })).title, "B");

    await t.test("an unwritable directory rejects at the temporary file's open", async (t) => {
      if (process.getuid?.() === 0) {
        t.skip("root ignores directory permissions");
        return;
      }
      await chmod(fixture.swarmDir, 0o500);
      try {
        await assert.rejects(store.setTitle("C"), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /^roster write failed at /);
          assert.ok(error.message.includes(fixture.rosterFile));
          assert.equal((error.cause as NodeJS.ErrnoException).code, "EACCES");
          return true;
        });
      } finally {
        await chmod(fixture.swarmDir, 0o700);
      }

      assert.equal((await readRoster(fixture.rosterFile)).title, "B");
      assert.deepEqual(
        (await readdir(fixture.swarmDir)).filter((entry) => entry.endsWith(".tmp")),
        [],
      );
    });
  } finally {
    await chmod(fixture.swarmDir, 0o700).catch(() => undefined);
    await fixture.cleanup();
  }
});

test("concurrent mutations all reach the file", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.add({ name: "a", spawner: "coordinator" });
    await store.add({ name: "b", spawner: "coordinator" });

    await Promise.all([
      store.update("a", { status: "stopped" }),
      store.update("b", { parkedOn: 7 }),
      store.setTitle("Concurrent"),
    ]);

    const reopened = await RosterStore.open({ swarmDir: fixture.swarmDir });
    assert.equal(reopened.title, "Concurrent");
    assert.equal(reopened.get("a")?.status, "stopped");
    assert.equal(reopened.get("b")?.parkedOn, 7);
    assert.deepEqual(await readdir(fixture.swarmDir), ["roster.json"]);
  } finally {
    await fixture.cleanup();
  }
});

test("the coordinator row is seeded, immutable in status, and refuses killed resurrection", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "anthropic/claude-sonnet-4",
    });
    await assert.rejects(stat(fixture.swarmDir), { code: "ENOENT" });
    assert.equal(store.members()[0]?.name, "coordinator");
    assert.equal(store.members()[0]?.state, "waiting");

    await store.add({ name: "w1", spawner: "coordinator" });
    await store.update("w1", { status: "killed" });
    const before = await readFile(fixture.rosterFile);

    await assert.rejects(store.update("coordinator", { status: "killed" }), Error);
    await assert.rejects(store.update("w1", { status: "active" }), Error);
    await assert.rejects(store.remove("coordinator"), Error);
    await assert.rejects(store.add({ name: "coordinator", spawner: "coordinator" }), Error);
    assert.deepEqual(await readFile(fixture.rosterFile), before);

    const reopened = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "openai/gpt-5",
    });
    assert.equal(reopened.members()[0]?.model, "anthropic/claude-sonnet-4");
  } finally {
    await fixture.cleanup();
  }
});

test("add derives depth and remove drops a helper; healCrashedWorkers stops active rows", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.add({ name: "w1", spawner: "coordinator", model: "openai/gpt-5" });
    await store.add({ name: "h1", spawner: "w1" });

    assert.equal(store.get("w1")?.depth, 1);
    assert.equal(store.get("w1")?.state, "spawning");
    assert.equal(store.get("h1")?.depth, 2);

    await assert.rejects(store.add({ name: "w1", spawner: "coordinator" }), Error);
    await assert.rejects(store.add({ name: "all", spawner: "coordinator" }), Error);
    await assert.rejects(store.add({ name: "w3", spawner: "ghost" }), Error);

    await store.remove("h1");
    assert.deepEqual(
      store.members().map((entry) => entry.name),
      ["coordinator", "w1"],
    );
    await assert.rejects(store.remove("h1"), Error);

    const crashed = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await crashed.healCrashedWorkers();
    assert.equal(crashed.get("w1")?.status, "stopped");
    assert.equal(crashed.get("coordinator")?.status, "active");
  } finally {
    await fixture.cleanup();
  }
});

test("add reuses a cleaned killed name and rejects when cleanupPending is true", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.add({ name: "w1", spawner: "coordinator", model: "openai/gpt-5" });
    await store.update("w1", {
      status: "killed",
      workspaceRecord: {
        mode: "share",
        path: path.join(fixture.swarmDir, "worktrees", "w1"),
        managed: true,
        cleanupPending: true,
        repoRoot: "/repo",
      },
    });

    await assert.rejects(
      store.add({ name: "w1", spawner: "coordinator" }),
      /cleanup is still pending/,
    );

    await store.update("w1", {
      workspaceRecord: {
        mode: "share",
        path: path.join(fixture.swarmDir, "worktrees", "w1"),
        managed: true,
        cleanupPending: false,
        repoRoot: "/repo",
      },
    });
    const reused = await store.add({ name: "w1", spawner: "coordinator", model: "faux/faux-1" });
    assert.equal(reused.status, "active");
    assert.equal(reused.state, "spawning");
    assert.equal(reused.model, "faux/faux-1");
    assert.equal(store.members().filter((m) => m.name === "w1").length, 1);
  } finally {
    await fixture.cleanup();
  }
});
