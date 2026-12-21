import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { memberTable } from "../../src/board/board-store.ts";
import {
  addWorker,
  createSpawnHarness,
  readBoardFile,
  type SpawnHarness,
  waitFor,
  worktrees,
} from "./spawn-fixture.ts";

const settled = (harness: SpawnHarness, name: string) =>
  waitFor(
    () => harness.roster.get(name)?.state,
    (state) => state === "waiting",
    `"${name}" waiting`,
  );

const replies = (harness: SpawnHarness, count = 30) =>
  harness.respond(Array.from({ length: count }, () => fauxAssistantMessage("ok")));

/** Holds `roster.add` for `name` until the returned release is called. */
const holdRosterAdd = (harness: SpawnHarness, name: string): (() => void) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const add = harness.roster.add.bind(harness.roster);
  harness.roster.add = async (input) => {
    if (input.name === name) await gate;
    return add(input);
  };
  return release;
};

test("a caller killed while its add is in flight spawns nothing (F31)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await settled(harness, "w1");
  const release = holdRosterAdd(harness, "h1");

  const added = harness.actions.add("w1", { name: "h1", brief: "help", model: harness.models[0] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const killed = await harness.actions.kill("coordinator", "w1");
  release();

  await assert.rejects(added, /spawner "w1" is killed/);
  assert.equal(killed.killed[0]?.orphans, undefined);
  assert.equal(harness.roster.get("h1"), undefined);
});

test("a helper an add lands while its caller is being killed is reported as an orphan (F31)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await settled(harness, "w1");

  const added = harness.actions
    .add("w1", { name: "h1", brief: "help", model: harness.models[0] })
    .catch(() => undefined);
  const killed = await harness.actions.kill("coordinator", "w1");
  await added;

  const helper = harness.roster.get("h1");
  if (helper !== undefined && helper.status !== "killed") {
    assert.deepEqual(killed.killed[0]?.orphans, ["h1"]);
  }
});

test("a killed caller's name is not reused while its helper is still starting (F31)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await addWorker(harness, { name: "w2", brief: "b" });
  await settled(harness, "w1");
  await settled(harness, "w2");
  const release = holdRosterAdd(harness, "sub");

  const helper = harness.actions.add("w1", { name: "sub", brief: "b", model: harness.models[0] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await harness.runtime.kill("w1");
  await assert.rejects(
    harness.actions.add("w2", { name: "w1", brief: "b", model: harness.models[0] }),
    /helpers it added are still starting/,
  );
  release();

  await assert.rejects(helper, /spawner "w1" is killed/);
  assert.equal(harness.roster.get("sub"), undefined);
  assert.equal(harness.roster.get("w1")?.status, "killed");
});

test("a caller killed partway through its group kill stops there (F34)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await settled(harness, "w1");
  await harness.actions.add("w1", { name: "h", n: 2, brief: "b", model: harness.models[0] });
  await settled(harness, "h-1");
  await settled(harness, "h-2");
  const kill = harness.runtime.kill.bind(harness.runtime);
  let first = true;
  harness.runtime.kill = async (name) => {
    const result = await kill(name);
    if (first) {
      first = false;
      await kill("w1");
    }
    return result;
  };

  const result = await harness.actions.kill("w1", "h");

  assert.deepEqual(
    result.killed.map((entry) => entry.name),
    ["h-1"],
  );
  assert.equal(harness.roster.get("h-2")?.status, "active");
});

test("a caller killed while switching a helper's model neither switches nor prompts it (F34)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await settled(harness, "w1");
  await harness.actions.add("w1", { name: "h1", brief: "b", model: harness.models[0] });
  await settled(harness, "h1");
  const before = harness.prompts.get("h1")?.length ?? 0;
  const session = harness.sessions.get("h1");
  assert.ok(session !== undefined);
  const setModel = session.setModel.bind(session);
  session.setModel = async (model) => {
    await harness.runtime.kill("w1");
    return setModel(model);
  };

  await assert.rejects(
    harness.actions.model("w1", { name: "h1", model: harness.models[1] }),
    /"w1" is killed/,
  );
  assert.equal(harness.roster.get("h1")?.model, harness.models[0]);
  assert.equal(harness.prompts.get("h1")?.length ?? 0, before);
});

test("a target killed while its model is being set keeps its killed row unchanged (F34)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  replies(harness);
  await addWorker(harness, { name: "w1", brief: "b" });
  await settled(harness, "w1");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const setModel = session.setModel.bind(session);
  session.setModel = async (model) => {
    await setModel(model);
    await harness.runtime.kill("w1");
  };

  await assert.rejects(
    harness.actions.model("coordinator", { name: "w1", model: harness.models[1] }),
    /was killed while its model was being switched/,
  );
  const row = harness.roster.get("w1");
  assert.equal(row?.status, "killed");
  assert.equal(row?.model, harness.models[0]);
});

test("a reused name starts with no posts of its own and gets the silent-worker notice (F35)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator hi" })]),
    fauxAssistantMessage("done"),
  ]);
  await addWorker(harness, { name: "w1", brief: "b" });
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.member === "w1" && post.text === "@coordinator hi"),
    "the first w1's post",
  );
  await settled(harness, "w1");
  await harness.actions.kill("coordinator", "w1");
  const head = harness.board.head();

  harness.respond([fauxAssistantMessage("silent")]);
  await addWorker(harness, { name: "w1", brief: "again" });
  const notice = await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) =>
      posts.some((post) => post.seq > head && /worker "w1" ended its turn without/.test(post.text)),
    "the silent-worker notice for the reused w1",
  );
  const posted = notice.find((post) => /worker "w1" ended its turn without/.test(post.text));
  const status = await harness.actions.status("coordinator");
  assert.equal(status.members.find((member) => member.name === "w1")?.lastPostSeq, posted?.seq);
});

test("a status row hides the posts a reused name's predecessor made (F35)", () => {
  const member = {
    name: "w1",
    state: "waiting" as const,
    model: null,
    workspace: { mode: "inherit" as const, path: "/repo" },
    spawner: "coordinator",
    depth: 1,
    spawnSeq: 5,
  };
  const state = { parkedOn: null, parkedMode: null, readSeq: 5, lastPostSeq: 3, lastPostTs: "t" };
  const [row] = memberTable([member], () => state).members;
  assert.equal(row?.lastPostSeq, 0);
  assert.equal(row?.lastPostTs, null);
  const [own] = memberTable([member], () => ({ ...state, lastPostSeq: 6 })).members;
  assert.equal(own?.lastPostSeq, 6);
});

test("a shutdown while a spawn prepares its workspace opens no session for it (F44)", async (t) => {
  const created: string[] = [];
  const harness = await createSpawnHarness({
    beforeSession: (name) => {
      created.push(name);
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  let release: () => void = () => undefined;
  let entered = false;
  const prepare = harness.workspace.prepareWithWarnings.bind(harness.workspace);
  harness.workspace.prepareWithWarnings = async (...args) => {
    entered = true;
    await new Promise<void>((done) => {
      release = done;
    });
    return prepare(...args);
  };

  const added = harness.actions.add("coordinator", {
    name: "w1",
    brief: "b",
    model: harness.models[0],
    workspace: "share",
  });
  await waitFor(
    () => entered,
    (value) => value,
    "the held prepare",
  );
  const shutdown = harness.runtime.shutdown(2000);
  release();
  await shutdown;

  await assert.rejects(added, /shutting down/);
  assert.deepEqual(created, []);
  assert.equal(harness.roster.get("w1"), undefined);
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("a kill during a batch spawn's brief wait removes the workspace once (F49)", async (t) => {
  let open: () => void = () => undefined;
  const held = new Promise<void>((done) => {
    open = done;
  });
  const harness = await createSpawnHarness({
    beforeSession: async (name) => {
      if (name === "b-1") await held;
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  const cleanups: string[] = [];
  const cleanup = harness.workspace.cleanup.bind(harness.workspace);
  harness.workspace.cleanup = async (name, record) => {
    const result = await cleanup(name, record);
    cleanups.push(`${name}:${result.status}`);
    return result;
  };

  const added = harness.actions.add("coordinator", {
    name: "b",
    n: 2,
    brief: "b",
    model: harness.models[0],
    workspace: "share",
  });
  await waitFor(
    () => harness.sessions.has("b-2"),
    (value) => value,
    "b-2's session",
  );
  await harness.runtime.kill("b-2");
  open();
  await added.catch(() => undefined);

  assert.deepEqual(cleanups, ["b-2:cleaned"]);
  const row = harness.roster.get("b-2");
  assert.equal(row?.status, "killed");
  assert.equal(row?.workspaceRecord?.cleanupPending, false);
});

test("a failed middle slot in a task batch does not let later briefs overtake earlier ones (F77)", async (t) => {
  let open: () => void = () => undefined;
  let held = false;
  let failed = false;
  const gate = new Promise<void>((done) => {
    open = done;
  });
  const harness = await createSpawnHarness({
    beforeSession: async (name) => {
      if (name === "b-1") {
        held = true;
        await gate;
      }
      if (name === "b-2") {
        failed = true;
        throw new Error("b-2 failed");
      }
    },
  });
  t.after(harness.cleanup);
  replies(harness, 10);

  const added = harness.actions.add("coordinator", {
    name: "b",
    tasks: ["first", "middle fails", "last"],
    brief: "work",
    model: harness.models[0],
    workspace: "share",
  });
  await waitFor(
    () => held && failed,
    (value) => value,
    "b-1 held and b-2 failed",
  );
  open();
  const result = await added;
  assert.deepEqual(
    result.members.map((member) => member.name),
    ["b-1", "b-3"],
  );
  assert.deepEqual(
    result.failed?.map((member) => member.name),
    ["b-2"],
  );
  const [first, last] = result.members;
  assert.ok((first?.briefSeq ?? 0) > 0 && (first?.briefSeq ?? 0) < (last?.briefSeq ?? 0));
  const briefs = (await readBoardFile(harness.swarmDir))
    .filter((post) => post.member === "coordinator" && /^@b-[13] /.test(post.text))
    .map((post) => post.text.split(" ")[0]);
  assert.deepEqual(briefs, ["@b-1", "@b-3"]);
});
