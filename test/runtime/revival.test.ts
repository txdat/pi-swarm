import assert from "node:assert/strict";
import { rm, stat } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  readBoardFile,
  row,
  type SpawnHarness,
  transcriptText,
  waitFor,
} from "./spawn-fixture.ts";

const reload = async (
  harness: Awaited<ReturnType<typeof createSpawnHarness>>,
  names: readonly string[],
): Promise<void> => {
  await harness.runtime.dispose();
  for (const name of names) await harness.roster.update(name, { status: "stopped" });
};

test("a stopped worker revives from its session file with its history and the wake post", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("the first turn is done"),
  ]);
  await addWorker(harness, { name: "w1", brief: "remember the plan" });
  await idle(harness, "w1");
  const parked = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );
  const firstSession = harness.sessions.get("w1");
  assert.ok(firstSession !== undefined);
  const sessionFile = harness.roster.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");

  await reload(harness, ["w1"]);
  assert.equal((await row(harness, "w1")).state, "stopped");
  const parkedSince = parked.parkedOn ?? 0;
  assert.equal(harness.board.wait({ member: "w1", since: parkedSince }).status, "parked");

  harness.respond([fauxAssistantMessage("back on the plan")]);
  const receipt = await harness.runtime.post("coordinator", "@w1 resume the plan");
  assert.deepEqual(receipt.warnings, []);
  const revived = await waitFor(
    () => harness.sessions.get("w1") !== firstSession,
    (reopened) => reopened,
    "the revived session",
  );
  assert.ok(revived);
  const reopened = harness.sessions.get("w1");
  assert.ok(reopened !== undefined && reopened !== firstSession);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  assert.equal(reopened.sessionFile, sessionFile);
  assert.deepEqual(transcriptText(reopened, "user"), [
    `You are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: remember the plan`,
    "#2 coordinator: @w1 resume the plan",
  ]);
  assert.deepEqual(transcriptText(reopened, "assistant"), [
    "the first turn is done",
    "back on the plan",
  ]);

  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].text, /^#\d+ coordinator: @w1 resume the plan$/);
  assert.equal(
    (dispatched[0].options as { expandPromptTemplates?: boolean }).expandPromptTemplates,
    false,
  );
  assert.equal((await row(harness, "w1")).parkedOn, 2);
});

test("a mention of a stopped worker that cannot be revived notifies the swarm", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  const parked = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );

  await reload(harness, ["w1"]);
  await harness.roster.update("w1", { model: "gone/model" });
  assert.equal(harness.board.wait({ member: "w1", since: parked.parkedOn ?? 0 }).status, "parked");

  await harness.runtime.post("coordinator", "@w1 are you there?");
  const notice = await waitFor(
    () => readBoardFile(harness.swarmDir).then((posts) => posts.at(-1)),
    (post) => post?.text.includes("could not be revived") === true,
    "the revival notice",
  );
  assert.ok(notice !== undefined);
  assert.deepEqual(notice.mentions, ["coordinator"]);
  assert.match(notice.text, /gone\/model/);
  assert.equal((await row(harness, "w1")).state, "stopped");
  assert.equal(harness.sessions.size, 1);
});

test("a revival past the live-worker cap is refused and retried once a slot is freed", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 1 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
    fauxAssistantMessage("holding the slot"),
    fauxAssistantMessage("back on the plan"),
  ]);
  await addWorker(harness, { name: "w1", brief: "remember the plan" });
  await idle(harness, "w1");
  const parked = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );
  const firstSession = harness.sessions.get("w1");
  assert.ok(firstSession !== undefined);

  await reload(harness, ["w1"]);
  assert.equal(harness.board.wait({ member: "w1", since: parked.parkedOn ?? 0 }).status, "parked");
  await addWorker(harness, { name: "w2", brief: "hold the slot" });
  await idle(harness, "w2");

  const mention = await harness.runtime.post("coordinator", "@w1 resume the plan");
  const notice = await waitFor(
    () => readBoardFile(harness.swarmDir).then((posts) => posts.at(-1)),
    (post) => post !== undefined && post.seq > mention.seq && post.mentions.includes("coordinator"),
    "the cap notice",
  );
  assert.ok(notice !== undefined);
  assert.match(notice.text, /1 live \(maxLiveWorkers 1\)/);
  assert.equal((await row(harness, "w1")).state, "stopped");
  assert.equal(harness.sessions.get("w1"), firstSession);

  await harness.actions.kill("coordinator", "w2");
  await harness.runtime.post("coordinator", "@w1 the slot is free");
  const revived = await waitFor(
    () => harness.sessions.get("w1"),
    (reopened) => reopened !== undefined && reopened !== firstSession,
    "the revived session",
  );
  assert.ok(revived !== undefined);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.deepEqual(transcriptText(revived, "assistant"), ["parked", "back on the plan"]);
});

test("two mentions sharing one free slot open one revival and refuse the other", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 1 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked"),
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 2 })]),
    fauxAssistantMessage("parked"),
    fauxAssistantMessage("awake"),
  ]);
  await addWorker(harness, { name: "w1", brief: "first" });
  await idle(harness, "w1");
  const first = await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await reload(harness, ["w1"]);
  await addWorker(harness, { name: "w2", brief: "second" });
  await idle(harness, "w2");
  const second = await awaitRow(harness, "w2", (member) => member.state === "waiting");
  await reload(harness, ["w2"]);

  assert.equal(harness.board.wait({ member: "w1", since: first.parkedOn ?? 0 }).status, "parked");
  assert.equal(harness.board.wait({ member: "w2", since: second.parkedOn ?? 0 }).status, "parked");

  await harness.runtime.post("coordinator", "@w1 @w2 wake up");
  const notice = await waitFor(
    () =>
      readBoardFile(harness.swarmDir).then((posts) =>
        posts.find((post) => post.text.includes("was not revived")),
      ),
    (post) => post !== undefined,
    "the cap notice",
  );
  assert.ok(notice !== undefined);
  assert.match(notice.text, /1 live \(maxLiveWorkers 1\)/);
  // Each revival checks its files before it takes the slot, so either mention may get there first.
  assert.equal(harness.sessionCreations.length, 3);
  const revived = harness.sessionCreations[2] ?? "";
  assert.match(revived, /^w[12]$/);
  await awaitRow(harness, revived, (member) => member.state === "waiting");
  assert.equal((await row(harness, revived === "w1" ? "w2" : "w1")).state, "stopped");
});

for (const [label, damage] of [
  ["a deleted session file", "session"],
  ["a deleted workspace", "workspace"],
  ["no workspace record", "record"],
] as const) {
  test(`revival with ${label} leaves the member stopped with a notice`, async (t) => {
    const harness = await createSpawnHarness();
    t.after(harness.cleanup);
    harness.respond([fauxAssistantMessage("done")]);
    await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
    await idle(harness, "w1");
    await reload(harness, ["w1"]);
    const saved = harness.roster.get("w1");
    assert.ok(saved?.sessionFile && saved.workspaceRecord);
    if (damage === "session") await rm(saved.sessionFile);
    if (damage === "workspace") {
      await rm(saved.workspaceRecord.path, { recursive: true, force: true });
    }
    if (damage === "record") await harness.roster.update("w1", { workspaceRecord: null });
    const first = harness.sessions.get("w1");

    await harness.runtime.post("coordinator", "@w1 resume");

    await waitFor(
      () => readBoardFile(harness.swarmDir),
      (posts) => posts.some((post) => post.text.includes("could not be revived")),
      "the failed-revival notice",
    );
    assert.equal(harness.roster.get("w1")?.status, "stopped");
    assert.equal(harness.sessions.get("w1"), first);
  });
}

test("a worker whose brief was rejected revives with a fresh session and gets the brief", async (t) => {
  let rejecting = true;
  const opened: Awaited<ReturnType<typeof createAgentSession>>["session"][] = [];
  const harness = await createSpawnHarness({
    createSession: async ({ options }) => {
      const result = await createAgentSession(options);
      opened.push(result.session);
      if (rejecting) {
        result.session.prompt = async () => {
          throw new Error("rejected");
        };
      }
      return result;
    },
  });
  t.after(harness.cleanup);
  const brief = `work ${"x".repeat(2500)}`;
  await addWorker(harness, { name: "w1", brief });
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.text.includes("undelivered: #1")),
    "the failure notice",
  );
  await reload(harness, ["w1"]);
  rejecting = false;

  harness.respond([fauxAssistantMessage("on it"), fauxAssistantMessage("and resumed")]);
  await harness.runtime.post("coordinator", "@w1 try again");

  const prompts = await waitFor(
    () => {
      const revived = opened[1];
      return revived === undefined ? [] : transcriptText(revived, "user");
    },
    (texts) => texts.length === 2,
    "the brief and the wake",
  );
  assert.equal(
    prompts[0],
    `You are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: ${brief}`,
  );
  assert.match(prompts[1] ?? "", /@w1 try again/);
});

test("an unbriefed worker whose mention turn wrote a session file still gets its brief on revival (F84)", async (t) => {
  const opened: Awaited<ReturnType<typeof createAgentSession>>["session"][] = [];
  let rejected = false;
  const harness = await createSpawnHarness({
    createSession: async ({ options }) => {
      const result = await createAgentSession(options);
      opened.push(result.session);
      if (opened.length === 1) {
        const original = result.session.prompt.bind(result.session);
        result.session.prompt = (text, promptOptions) => {
          if (!rejected) {
            rejected = true;
            return Promise.reject(new Error("rejected"));
          }
          return original(text, promptOptions);
        };
      }
      return result;
    },
  });
  t.after(harness.cleanup);
  await addWorker(harness, { name: "w1", brief: "SECRET-BRIEF" });
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.text.includes("undelivered: #1")),
    "the failed brief notice",
  );
  harness.respond([
    fauxAssistantMessage("answer to mention"),
    fauxAssistantMessage("revived brief reply"),
    fauxAssistantMessage("wake reply"),
  ]);
  await harness.runtime.post("coordinator", "@w1 do the mention thing");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await waitFor(
    () => harness.board.isParked("w1"),
    (value) => value,
    "the auto park",
  );
  const sessionFile = harness.roster.get("w1")?.sessionFile ?? "";
  assert.equal(
    await stat(sessionFile).then(
      () => true,
      () => false,
    ),
    true,
  );
  assert.equal(harness.roster.get("w1")?.unbriefedSeq, 1);

  await reload(harness, ["w1"]);
  await harness.runtime.post("coordinator", "@w1 wake again");
  await waitFor(
    () => opened.length,
    (count) => count >= 2,
    "the revived session",
  );
  const revived = opened[1];
  assert.ok(revived !== undefined);
  const texts = await waitFor(
    () => transcriptText(revived, "user"),
    (entries) =>
      entries.some((entry) => entry.includes('You are "w1"')) &&
      entries.some((entry) => entry.includes("@w1 wake again")),
    "the brief and wake after revival",
  );
  assert.ok(texts.some((entry) => entry.includes("@w1 do the mention thing")));
  assert.ok(texts.some((entry) => entry.includes("SECRET-BRIEF")));
  await waitFor(
    () => harness.roster.get("w1")?.unbriefedSeq,
    (value) => value === undefined,
    "the unbriefed marker cleared",
  );
});

test("a revival handing over the brief counts once against the worker cap", async (t) => {
  let opened = 0;
  let sending = false;
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = await createSpawnHarness({
    maxLiveWorkers: 2,
    createSession: async ({ options }) => {
      const result = await createAgentSession(options);
      opened += 1;
      const original = result.session.prompt.bind(result.session);
      if (opened === 1) {
        result.session.prompt = async () => {
          throw new Error("rejected");
        };
      } else if (opened === 2) {
        result.session.prompt = async (text, promptOptions) => {
          sending = true;
          await held;
          return original(text, promptOptions);
        };
      }
      return result;
    },
  });
  t.after(harness.cleanup);
  await addWorker(harness, { name: "w1", brief: "work" });
  await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.text.includes("undelivered: #1")),
    "the failure notice",
  );
  await reload(harness, ["w1"]);
  harness.respond(Array.from({ length: 3 }, () => fauxAssistantMessage("ok")));
  const posted = harness.runtime.post("coordinator", "@w1 try again");

  try {
    await waitFor(
      () => sending,
      (reached) => reached,
      "the brief on its way",
    );
    await addWorker(harness, { name: "w2", brief: "second" });
    assert.equal(harness.roster.get("w2")?.status, "active");
  } finally {
    release();
    await posted;
  }
});

/** A harness whose first worker session rejects its first prompt: the spawn brief. */
const rejectingBrief = (): Promise<SpawnHarness> =>
  createSpawnHarness({
    createSession: async ({ options }) => {
      const result = await createAgentSession(options);
      const original = result.session.prompt.bind(result.session);
      let rejected = false;
      result.session.prompt = (text, promptOptions) => {
        if (rejected) return original(text, promptOptions);
        rejected = true;
        return Promise.reject(new Error("rejected"));
      };
      return result;
    },
  });

/** Holds the `unbriefedSeq` writes that `matches` picks, keeping their order among themselves. */
const holdMarkerWrites = (harness: SpawnHarness, matches: (marker: number | null) => boolean) => {
  const update = harness.roster.update.bind(harness.roster);
  let release = (): void => {};
  let chain: Promise<unknown> = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held: (number | null)[] = [];
  let queued = false;
  harness.roster.update = (name, patch) => {
    const marker = patch.unbriefedSeq;
    if (marker === undefined || !(queued || matches(marker))) return update(name, patch);
    queued = true;
    held.push(marker);
    const run = chain.then(() => update(name, patch));
    chain = run;
    return run;
  };
  return { held, release: () => release(), drained: () => chain };
};

const failureNotice = (harness: SpawnHarness) =>
  waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.text.includes("undelivered: #1")),
    "the failure notice",
  );

test("a rejected brief keeps its unbriefed marker while a later mention turn settles", async (t) => {
  const harness = await rejectingBrief();
  t.after(harness.cleanup);
  await addWorker(harness, { name: "w1", brief: "work" });
  await failureNotice(harness);

  harness.respond([fauxAssistantMessage("done")]);
  await harness.runtime.post("coordinator", "@w1 go");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await waitFor(
    () => harness.board.isParked("w1"),
    (parked) => parked,
    "the auto-park",
  );
  assert.equal(harness.roster.get("w1")?.unbriefedSeq, 1);
});

test("a mention accepted before the unbriefed marker is written does not clear it", async (t) => {
  const harness = await rejectingBrief();
  t.after(harness.cleanup);
  const marker = holdMarkerWrites(harness, (value) => value !== null);
  harness.respond([fauxAssistantMessage("done")]);
  const added = addWorker(harness, { name: "w1", brief: "work" });

  try {
    await failureNotice(harness);
    await harness.runtime.post("coordinator", "@w1 go");
    await waitFor(
      () => harness.faux.state.callCount,
      (calls) => calls === 1,
      "the turn the mention started",
    );
    await awaitRow(harness, "w1", (member) => member.state === "waiting");
  } finally {
    marker.release();
  }
  await added;
  await marker.drained();
  assert.equal(harness.roster.get("w1")?.unbriefedSeq, 1);
});

test("a kill during a revival removes the workspace only after the reopen settles (F39)", async (t) => {
  let release: () => void = () => undefined;
  let blocking = false;
  let workspace = "";
  let cwdWhenResumed: boolean | undefined;
  let held = false;
  const present = (target: string) =>
    stat(target).then(
      () => true,
      () => false,
    );
  const harness = await createSpawnHarness({
    createSession: async (request) => {
      if (blocking) {
        await new Promise<void>((done) => {
          release = done;
          held = true;
        });
        cwdWhenResumed = await present(workspace);
      }
      return createAgentSession(request.options);
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
  await addWorker(harness, { name: "w1", brief: "b", workspace: "share" });
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  workspace = harness.roster.get("w1")?.workspaceRecord?.path ?? "";
  await reload(harness, ["w1"]);
  blocking = true;

  const mention = harness.actions.post("coordinator", "@w1 resume").catch(() => undefined);
  await waitFor(
    () => held,
    (value) => value,
    "the blocked reopen",
  );
  const killing = harness.runtime.kill("w1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await present(workspace), true, "the workspace stays while the reopen runs");
  release();

  const killed = await killing;
  await mention;
  assert.equal(cwdWhenResumed, true);
  assert.equal(killed.workspace.status, "cleaned");
  assert.equal(await present(workspace), false);
  assert.equal(harness.roster.get("w1")?.status, "killed");
});
