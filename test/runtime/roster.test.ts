import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { SwarmError } from "../../src/runtime/errors.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import { coordinator, createSwarmFixture, member, readRoster } from "./fixture.ts";

test("the roster's other fields round-trip and the file carries no counter", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "anthropic/claude-sonnet-4",
    });
    const workspaceRecord = {
      mode: "share" as const,
      path: path.join(fixture.swarmDir, "worktrees", "w1"),
      managed: true,
      cleanupPending: false,
      repoRoot: "/repo",
    };
    await store.add({ name: "w1", role: "worker", spawner: "coordinator" });
    await store.update("w1", {
      state: "waiting",
      model: "openai/gpt-5",
      parkedOn: 4,
      sessionFile: "/sessions/w1.jsonl",
      workspaceRecord,
    });
    await store.setTitle("Swarm A");

    const document = await readRoster(fixture.rosterFile);
    assert.equal(document.title, "Swarm A");
    assert.deepEqual(
      document.members.map((member) => member.name),
      ["coordinator", "w1"],
    );
    const persisted = document.members.find((member) => member.name === "w1");
    assert.ok(persisted !== undefined);
    assert.equal(persisted.state, "waiting");
    assert.equal(persisted.model, "openai/gpt-5");
    assert.deepEqual(persisted.channels, ["main"]);
    assert.equal(persisted.sessionFile, "/sessions/w1.jsonl");
    assert.deepEqual(persisted.workspaceRecord, workspaceRecord);
    assert.equal(persisted.parkedOn, 4);

    const text = await readFile(fixture.rosterFile, "utf8");
    assert.equal(text.includes("readSeq"), false, text);
    assert.equal(text.includes("lastPostSeq"), false, text);

    const reopened = await RosterStore.open({ swarmDir: fixture.swarmDir });
    assert.equal(reopened.title, "Swarm A");
    assert.deepEqual(reopened.members(), store.members());
    assert.deepEqual(reopened.get("w1"), store.get("w1"));
    assert.deepEqual(await readdir(fixture.swarmDir), ["roster.json"]);
  } finally {
    await fixture.cleanup();
  }
});

test("a legacy roster file opens and its next write drops the counters", async () => {
  const fixture = await createSwarmFixture();
  try {
    // `<swarmDir>` does not exist before the open, so the legacy document is written raw: the
    // store's own writer no longer offers the two counters.
    await mkdir(fixture.swarmDir, { recursive: true });
    await writeFile(
      fixture.rosterFile,
      `${JSON.stringify(
        {
          title: null,
          members: [
            { ...coordinator({ model: "anthropic/claude-sonnet-4" }), readSeq: 1, lastPostSeq: 2 },
            {
              ...member("w1", { model: "openai/gpt-5" }),
              readSeq: 1,
              lastPostSeq: 2,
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
    assert.equal("readSeq" in opened, false, JSON.stringify(opened));
    assert.equal("lastPostSeq" in opened, false, JSON.stringify(opened));
    assert.equal(opened.name, "w1");
    assert.equal(opened.state, "working");
    assert.equal(opened.model, "openai/gpt-5");

    await store.update("w1", { state: "waiting" });
    const text = await readFile(fixture.rosterFile, "utf8");
    assert.equal(text.includes("readSeq"), false, text);
    assert.equal(text.includes("lastPostSeq"), false, text);

    const reopened = await RosterStore.open({ swarmDir: fixture.swarmDir });
    assert.equal(reopened.get("w1")?.state, "waiting");
    assert.deepEqual(reopened.get("w1"), store.get("w1"));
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
      await assert.rejects(store.setTitle("Second"), SwarmError);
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
          assert.ok(error instanceof SwarmError, `setTitle threw ${String(error)}`);
          assert.match(error.message, /^roster write failed at /);
          assert.ok(
            error.message.includes(fixture.rosterFile),
            `message names ${fixture.rosterFile}: ${error.message}`,
          );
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
      store.update("a", { readSeq: 1 }),
      store.update("b", { readSeq: 2 }),
      store.setTitle("Concurrent"),
    ]);

    const reopened = await RosterStore.open({ swarmDir: fixture.swarmDir });
    assert.equal(reopened.title, "Concurrent");
    assert.equal(reopened.get("a")?.readSeq, 1);
    assert.equal(reopened.get("b")?.readSeq, 2);
    assert.deepEqual(await readdir(fixture.swarmDir), ["roster.json"]);
  } finally {
    await fixture.cleanup();
  }
});

test("the coordinator row is seeded persisted and is immutable", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "anthropic/claude-sonnet-4",
    });
    await assert.rejects(stat(fixture.swarmDir), { code: "ENOENT" });
    assert.deepEqual(store.members()[0], {
      name: "coordinator",
      role: "coordinator",
      state: "working",
      model: "anthropic/claude-sonnet-4",
      channels: ["main"],
      spawner: null,
      depth: 0,
      sessionFile: null,
      workspaceRecord: null,
      readSeq: 0,
      lastPostSeq: 0,
      parkedOn: null,
    });

    await store.add({ name: "w1", role: "worker", spawner: "coordinator" });
    await store.setTitle("T");
    const persisted = await readRoster(fixture.rosterFile);
    assert.deepEqual(
      persisted.members.map((member) => member.name),
      ["coordinator", "w1"],
    );
    assert.equal(persisted.members[0].model, "anthropic/claude-sonnet-4");
    const before = await readFile(fixture.rosterFile);

    await assert.rejects(store.update("coordinator", { state: "killed" }), SwarmError);
    await assert.rejects(store.remove("coordinator"), SwarmError);
    await assert.rejects(
      store.add({ name: "coordinator", role: "worker", spawner: "coordinator" }),
      SwarmError,
    );
    assert.deepEqual(await readFile(fixture.rosterFile), before);

    const reopened = await RosterStore.open({
      swarmDir: fixture.swarmDir,
      coordinatorModel: "openai/gpt-5",
    });
    assert.equal(reopened.members()[0].model, "anthropic/claude-sonnet-4");
  } finally {
    await fixture.cleanup();
  }
});

test("add derives depth and defaults and remove drops a helper", async () => {
  const fixture = await createSwarmFixture();
  try {
    const store = await RosterStore.open({ swarmDir: fixture.swarmDir });
    await store.add({ name: "w1", role: "worker", spawner: "coordinator", model: "openai/gpt-5" });
    await store.add({ name: "h1", role: "worker", spawner: "w1" });
    await store.add({
      name: "w2",
      role: "worker",
      spawner: "coordinator",
      channels: ["main", "ops"],
    });

    assert.deepEqual(store.get("w1"), {
      name: "w1",
      role: "worker",
      state: "spawning",
      model: "openai/gpt-5",
      channels: ["main"],
      spawner: "coordinator",
      depth: 1,
      sessionFile: null,
      workspaceRecord: null,
      readSeq: 0,
      lastPostSeq: 0,
      parkedOn: null,
    });
    assert.equal(store.get("h1")?.depth, 2);
    assert.deepEqual(store.get("w2")?.channels, ["main", "ops"]);

    await assert.rejects(
      store.add({ name: "w1", role: "worker", spawner: "coordinator" }),
      SwarmError,
    );
    await assert.rejects(
      store.add({ name: "all", role: "worker", spawner: "coordinator" }),
      SwarmError,
    );
    await assert.rejects(
      store.add({ name: "w3", role: "coordinator", spawner: "coordinator" }),
      SwarmError,
    );
    await assert.rejects(store.add({ name: "w3", role: "worker", spawner: "ghost" }), SwarmError);
    assert.equal(store.members().length, 4);

    await store.remove("h1");
    assert.deepEqual(
      store.members().map((member) => member.name),
      ["coordinator", "w1", "w2"],
    );
    await assert.rejects(store.remove("h1"), SwarmError);
  } finally {
    await fixture.cleanup();
  }
});

test("a malformed roster file rejects with its path and reason", async () => {
  const fixture = await createSwarmFixture();
  const valid = coordinator();
  const cases: Array<[string, RegExp]> = [
    ["{", /JSON/],
    [JSON.stringify({ title: 1, members: [] }), /title/],
    [
      JSON.stringify({
        title: null,
        members: [{ ...valid, name: "A", depth: 1, spawner: "coordinator" }],
      }),
      /name/,
    ],
    [
      JSON.stringify({
        title: null,
        members: [
          { ...valid, name: "w1", role: "worker", depth: 1, spawner: "coordinator" },
          { ...valid, name: "w1", role: "worker", depth: 1, spawner: "coordinator" },
        ],
      }),
      /w1/,
    ],
  ];
  try {
    for (const [index, [contents, expected]] of cases.entries()) {
      const swarmDir = path.join(fixture.base, `swarm-${index}`);
      await mkdir(swarmDir, { recursive: true });
      const file = path.join(swarmDir, "roster.json");
      await writeFile(file, contents);

      await assert.rejects(RosterStore.open({ swarmDir }), (error: unknown) => {
        assert.ok(error instanceof SwarmError, `open threw ${String(error)}`);
        assert.ok(error.message.includes(file), `message names ${file}: ${error.message}`);
        assert.match(error.message, expected);
        return true;
      });
      assert.equal(await readFile(file, "utf8"), contents);
    }
  } finally {
    await fixture.cleanup();
  }
});
