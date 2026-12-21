import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { MAX_WARNING_LINES } from "../../src/board/board-store.ts";
import { createWorkerTools, type SwarmActionHandler } from "../../src/runtime/tools.ts";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  readBoardFile,
  type SpawnHarness,
  waitFor,
  worktrees,
} from "./spawn-fixture.ts";

const MODEL = "faux/faux-1";
const ALT = "faux/faux-2";

const settled = (harness: SpawnHarness, name: string) =>
  awaitRow(harness, name, (member) => member.state === "waiting");

test("post mentions, errors, and kill names are bounded output (F54)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const mentions = Array.from({ length: 5000 }, (_, index) => `@x${index}`).join(" ");
  const receipt = await harness.actions.post("coordinator", `${mentions} ${"z".repeat(2500)}`);
  assert.ok(receipt.warnings.length <= MAX_WARNING_LINES + 1);
  assert.ok(receipt.warnings.join("\n").length < 4_000);
  const saved = await readBoardFile(harness.swarmDir);
  assert.ok((saved.at(-1)?.text.length ?? 0) < 500);

  const huge = "a".repeat(100_000);
  await assert.rejects(
    harness.actions.add("coordinator", { name: huge, brief: "b", model: MODEL }),
    (error: Error) => error.message.length < 1_000,
  );
  await assert.rejects(
    harness.actions.kill("coordinator", huge),
    (error: Error) => error.message.length < 1_000,
  );
  await assert.rejects(
    harness.actions.add("coordinator", { name: "w1", brief: "b", model: huge }),
    (error: Error) => error.message.length < 1_000,
  );

  const actions = {
    kill: async () => ({
      killed: Array.from({ length: 1000 }, (_, index) => ({
        name: `w-${index}`,
        workspace: { status: "cleaned" as const },
      })),
    }),
  } as unknown as SwarmActionHandler;
  const tool = createWorkerTools({ caller: "coordinator", actions }).find(
    (entry) => entry.name === "swarm",
  );
  assert.ok(tool !== undefined);
  const output = await tool.execute(
    "call",
    { action: "kill", name: "w" } as never,
    undefined,
    undefined,
    undefined as never,
  );
  const text = output.content.map((block) => ("text" in block ? block.text : "")).join("");
  assert.ok(text.length < 2_000);
});

test("a failed name reuse keeps spawnSeq on the next successful add (F56)", async (t) => {
  let fail = false;
  const harness = await createSpawnHarness({
    beforeSession: (name) => {
      if (fail && name === "w1") throw new Error("simulated start failure");
    },
  });
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator hi" })]),
    fauxAssistantMessage("done"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.member === "w1" && post.text === "@coordinator hi"),
    "w1's first post",
  );
  await idle(harness, "w1");
  await harness.actions.kill("coordinator", "w1");

  fail = true;
  await assert.rejects(
    harness.actions.add("coordinator", { name: "w1", brief: "again", model: MODEL }),
  );
  fail = false;
  const start = harness.board.head();
  harness.respond([fauxAssistantMessage("ok")]);
  await harness.actions.add("coordinator", { name: "w1", brief: "again", model: MODEL });
  await idle(harness, "w1");
  const row = harness.roster.get("w1");
  assert.equal(row?.spawnSeq, start);
  const table = await harness.actions.status("coordinator");
  assert.equal(table.members.find((member) => member.name === "w1")?.lastPostSeq, 0);
});

test("kill during prepare opens no session and cleans the workspace (F57/F64a)", async (t) => {
  let release: () => void = () => undefined;
  let entered = false;
  const prepared = new Promise<void>((done) => {
    release = done;
  });
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const prepare = harness.workspace.prepareWithWarnings.bind(harness.workspace);
  harness.workspace.prepareWithWarnings = async (...args) => {
    entered = true;
    await prepared;
    return prepare(...args);
  };
  harness.respond([fauxAssistantMessage("ok")]);
  const added = harness.actions
    .add("coordinator", {
      name: "w1",
      brief: "b",
      model: MODEL,
      workspace: "share",
    })
    .catch((error: unknown) => error);
  await waitFor(
    () => entered,
    (value) => value,
    "prepare hold",
  );
  await harness.actions.kill("coordinator", "w1");
  release();
  const error = await added;
  assert.match(String(error), /killed while starting/);
  assert.equal(harness.sessions.has("w1"), false);
  assert.deepEqual(await worktrees(harness.repo), []);
  assert.equal(harness.roster.get("w1")?.status, "killed");
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.cleanupPending, false);
});

test("a rejected thinking level restores the live model so roster and session agree (F57/F64b)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  await addWorker(harness, { name: "w1", brief: "b", model: MODEL });
  await settled(harness, "w1");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const setThinkingLevel = session.setThinkingLevel.bind(session);
  session.setThinkingLevel = (level) => {
    if (session.model?.id === "faux-2") throw new Error("unsupported thinking level");
    setThinkingLevel(level);
  };

  await assert.rejects(
    harness.actions.model("coordinator", { name: "w1", model: `${ALT}:high` }),
    /unsupported thinking level/,
  );
  assert.equal(session.model?.id, "faux-1");
  assert.equal(harness.roster.get("w1")?.model, MODEL);
});

test("a killed row cannot have its model mutated by a racing stop-switch (F57/F72)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  await addWorker(harness, { name: "w1", brief: "b", model: MODEL });
  await settled(harness, "w1");
  await harness.actions.kill("coordinator", "w1");
  await assert.rejects(harness.actions.model("coordinator", { name: "w1", model: ALT }), /killed/);
  assert.equal(harness.roster.get("w1")?.model, MODEL);
});

test("kill during the post-session spawn window rejects add and cleans up (F57/F71)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  let release: () => void = () => undefined;
  let entered = false;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const update = harness.roster.update.bind(harness.roster);
  harness.roster.update = async (name, patch) => {
    if (name === "w1" && patch.sessionFile !== undefined) {
      entered = true;
      await held;
    }
    return update(name, patch);
  };
  harness.respond([fauxAssistantMessage("ok")]);
  const added = harness.actions
    .add("coordinator", {
      name: "w1",
      brief: "b",
      model: MODEL,
      workspace: "share",
    })
    .catch((error: unknown) => error);
  await waitFor(
    () => entered,
    (value) => value,
    "sessionFile write hold",
  );
  await harness.actions.kill("coordinator", "w1");
  release();
  const error = await added;
  assert.match(String(error), /killed/);
  assert.equal(harness.sessions.has("w1"), true);
  assert.equal(harness.prompts.get("w1")?.length ?? 0, 0);
  assert.deepEqual(await worktrees(harness.repo), []);
  assert.equal((await harness.actions.status("coordinator")).killedCount, 1);
});

test("killed, stopped, and unknown callers cannot post, read, or wait (F81)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  await addWorker(harness, { name: "w1", brief: "b", model: MODEL });
  await settled(harness, "w1");
  await harness.actions.kill("coordinator", "w1");
  for (const attempt of [
    async () => harness.actions.post("w1", "post after kill"),
    async () => harness.actions.read("w1", {}),
    async () => harness.actions.wait("w1", undefined, true),
    async () => harness.runtime.post("w1", "runtime post after kill"),
  ]) {
    await assert.rejects(attempt, /"w1"|cannot act|killed|unknown/);
  }
  assert.equal(
    (await readBoardFile(harness.swarmDir)).some(
      (post) => post.member === "w1" && post.text === "post after kill",
    ),
    false,
  );
});

test("a post whose commit races a kill is rejected before it reaches the board (F81)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  await addWorker(harness, { name: "w1", brief: "b", model: MODEL });
  await settled(harness, "w1");
  const original = harness.board.postMessage.bind(harness.board);
  let captured:
    | ((input: Parameters<typeof original>[0]) => ReturnType<typeof original>)
    | undefined;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let entered = false;
  harness.board.postMessage = (input) => {
    if (captured === undefined && input.member === "w1") {
      captured = original;
      entered = true;
      return gate.then(() => original(input));
    }
    return original(input);
  };
  const posted = harness.actions.post("w1", "raced post");
  await waitFor(
    () => entered,
    (value) => value,
    "post held before commit",
  );
  await harness.actions.kill("coordinator", "w1");
  release();
  await assert.rejects(posted, /"w1" is killed and cannot act/);
  const posts = await readBoardFile(harness.swarmDir);
  assert.equal(
    posts.some((post) => post.text === "raced post"),
    false,
  );
});

test("huge n and tasks are rejected before name allocation (F80)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const started = performance.now();
  await assert.rejects(
    harness.actions.add("coordinator", { name: "w", brief: "b", n: 1_000_000_000, model: MODEL }),
    /limited to 1000/,
  );
  assert.ok(performance.now() - started < 500);
  await assert.rejects(
    harness.actions.add("coordinator", {
      name: "w",
      brief: "b",
      tasks: Array.from({ length: 1001 }, () => "task"),
      model: MODEL,
    }),
    /limited to 1000/,
  );
});

test("a kill during an inherit helper spawn keeps the parent workspace until the helper dies (F82)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("lead done"), fauxAssistantMessage("helper briefed")]);
  await addWorker(harness, { name: "w1", brief: "lead", model: MODEL, workspace: "share" });
  await idle(harness, "w1");
  const w1Path = harness.roster.get("w1")?.workspaceRecord?.path ?? "";
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  const originalPost = harness.board.postMessage.bind(harness.board);
  harness.board.postMessage = (input) => {
    if (!held && input.text.startsWith("@h1 ")) {
      held = true;
      return gate.then(() => originalPost(input));
    }
    return originalPost(input);
  };

  const helperAdd = harness.actions.add("w1", {
    name: "h1",
    brief: "help inside",
    model: MODEL,
    workspace: "inherit",
  });
  await waitFor(
    () => held,
    (value) => value,
    "the held h1 brief post",
  );
  const during = harness.roster.get("h1");
  assert.equal(during?.state, "spawning");
  assert.equal(during?.workspaceRecord?.path, w1Path);
  assert.equal(harness.runtime.isLive("h1"), true);

  const killed = (await harness.actions.kill("coordinator", "w1")).killed[0];
  assert.equal(killed?.workspace.status, "cleanup_pending");
  assert.deepEqual(killed?.orphans, ["h1"]);
  assert.equal(
    await stat(w1Path).then(
      () => true,
      () => false,
    ),
    true,
  );

  release();
  const added = await helperAdd;
  assert.equal(added.members[0]?.name, "h1");
  await idle(harness, "h1");
  assert.equal(harness.runtime.isLive("h1"), true);
  assert.equal(harness.roster.get("h1")?.state, "waiting");
  assert.equal(harness.options.get("h1")?.cwd, w1Path);
  assert.equal(
    await stat(w1Path).then(
      () => true,
      () => false,
    ),
    true,
  );
  assert.equal(harness.prompts.get("h1")?.length, 1);

  await harness.actions.kill("coordinator", "h1");
  assert.equal(
    await stat(w1Path).then(
      () => true,
      () => false,
    ),
    false,
  );
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.cleanupPending, false);
});

test("share spawner keeps its workspace for a live inherit helper and cleans it after helper kill (F68)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("lead"), fauxAssistantMessage("helper")]);
  await addWorker(harness, { name: "w1", brief: "lead", model: MODEL, workspace: "share" });
  await idle(harness, "w1");
  await harness.actions.add("w1", {
    name: "h1",
    brief: "help",
    model: MODEL,
    workspace: "inherit",
  });
  await idle(harness, "h1");

  const killed = (await harness.actions.kill("coordinator", "w1")).killed[0];
  assert.equal(killed?.workspace.status, "cleanup_pending");
  const kept = await worktrees(harness.repo);
  assert.equal(kept.length, 1);
  assert.equal(harness.roster.get("h1")?.status, "active");
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.cleanupPending, true);

  await harness.actions.kill("coordinator", "h1");
  assert.deepEqual(await worktrees(harness.repo), []);
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.cleanupPending, false);
});
