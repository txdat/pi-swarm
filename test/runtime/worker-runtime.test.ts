import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { BoardPost } from "../../src/board/board-store.ts";
import { SwarmError } from "../../src/runtime/errors.ts";
import {
  createSpawnHarness,
  firstRequest,
  holdSessions,
  parkBriefPost,
  readBoardFile,
  type SpawnHarness,
  waitFor,
  worktrees,
} from "./spawn-fixture.ts";

const MODEL = "faux/faux-1";

/**
 * The highest number of spawns a batch may have in flight at once. The issue allows 2–4, so a
 * batch must overlap by at least two spawns and never hold more than four at a time.
 */
const SPAWN_BOUND = 4;

const add = (harness: SpawnHarness, input: { name: string } & Record<string, unknown>) =>
  harness.orchestrator.add("coordinator", {
    model: MODEL,
    workspace: "inherit",
    ...input,
  });

const idle = async (harness: SpawnHarness, name: string): Promise<void> => {
  const session = harness.sessions.get(name);
  assert.ok(session !== undefined, `no session recorded for "${name}"`);
  await session.waitForIdle();
};

const status = async (harness: SpawnHarness) => harness.orchestrator.status("coordinator");

/** Run Git in an explicit directory, as the fixture does, with its stderr as the failure detail. */
const git = (cwd: string, args: readonly string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (error, _stdout, stderr) => {
      if (error === null) resolve();
      else reject(new Error(`git ${args.join(" ")}: ${stderr.trim() || error.message}`));
    });
  });

const awaitRow = (
  harness: SpawnHarness,
  name: string,
  done: (member: Awaited<ReturnType<typeof status>>["members"][number]) => boolean,
) => waitFor(() => status(harness).then((rows) => row(rows, name)), done, `roster row "${name}"`);

const row = (rows: Awaited<ReturnType<typeof status>>, name: string) => {
  const found = rows.members.find((member) => member.name === name);
  assert.ok(found !== undefined, `no roster row for "${name}"`);
  return found;
};

const transcriptText = (session: AgentSession, role: string): string[] => {
  const texts: string[] = [];
  for (const message of session.state.messages) {
    if (message.role !== role) continue;
    if (!("content" in message)) continue;
    const content = message.content;
    if (typeof content === "string") {
      texts.push(content);
      continue;
    }
    for (const block of content) {
      if (block.type === "text") texts.push(block.text);
    }
  }
  return texts;
};

/** The `role: text` lines the overlay draws from one session's entries, flattened as it flattens. */
const drawnLines = (entries: readonly SessionEntry[]): string[] => {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = message.content;
    const text =
      typeof content === "string"
        ? content
        : content.map((block) => (block.type === "text" ? block.text : "")).join(" ");
    const flat = text.replace(/\s+/g, " ").trim();
    if (flat !== "") lines.push(`${message.role}: ${flat}`);
  }
  return lines;
};

const lastPost = async (harness: SpawnHarness): Promise<BoardPost> => {
  const posts = await readBoardFile(harness.swarmDir);
  const post = posts.at(-1);
  assert.ok(post !== undefined, "the board is empty");
  return post;
};

test("a spawn persists a working member and its brief before the first request", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  let postsAtRequest: BoardPost[] = [];
  let stateAtRequest: string | undefined;
  const harnessRow = async (name: string) =>
    (await harness.orchestrator.status("coordinator")).members.find(
      (member) => member.name === name,
    );
  harness.respond([
    async () => {
      postsAtRequest = await readBoardFile(harness.swarmDir);
      stateAtRequest = (await harnessRow("w1"))?.state;
      return fauxAssistantMessage("working");
    },
  ]);

  const cwdBefore = process.cwd();
  const spawned = await add(harness, { name: "w1", brief: "do the thing" });
  await idle(harness, "w1");

  const w1 = await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(stateAtRequest, "working");
  assert.deepEqual(
    { role: w1.role, model: w1.model, channels: w1.channels, spawner: w1.spawner, depth: w1.depth },
    { role: "worker", model: MODEL, channels: ["main"], spawner: "coordinator", depth: 1 },
  );
  assert.equal(spawned.members.length, 1);
  const persisted = harness.roster.get("w1");
  assert.ok(persisted !== null && typeof persisted?.sessionFile === "string");
  assert.deepEqual(persisted?.workspaceRecord, {
    mode: "inherit",
    path: harness.repo,
    managed: false,
    cleanupPending: false,
    repoRoot: null,
  });
  assert.equal(process.cwd(), cwdBefore);
  assert.equal(harness.options.get("w1")?.cwd, harness.repo);

  const post = postsAtRequest.at(-1);
  assert.ok(post !== undefined);
  assert.deepEqual(
    { member: post.member, channel: post.channel, text: post.text, mentions: post.mentions },
    { member: "coordinator", channel: "main", text: "@w1 do the thing", mentions: ["w1"] },
  );
  assert.equal(postsAtRequest.length, 1);
});

test("spawn latency keeps its p95 under the 250 ms budget", async (t) => {
  // The measurement spawns 20 workers at once, so the swarm raises the live-worker cap above them;
  // a spawn refused by the cap would have no first request to measure.
  const harness = await createSpawnHarness({ maxLiveWorkers: 20 });
  t.after(harness.cleanup);

  const latencies: number[] = [];
  for (let index = 1; index <= 20; index += 1) {
    const name = `w${index}`;
    const first = firstRequest();
    harness.respond([first.step]);
    const start = performance.now();
    await add(harness, { name, brief: "work" });
    const requestAt = await first.requested;
    latencies.push(requestAt - start);
  }

  const sorted = [...latencies].sort((left, right) => left - right);
  const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
  assert.equal(sorted.length, 20);
  assert.ok(p95 <= 250, `p95 spawn latency was ${p95.toFixed(1)} ms`);
});

test("briefs and wakeups are dispatched with prompt templates disabled", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("first"),
  ]);
  await add(harness, { name: "w1", brief: "/literal-brief" });
  await idle(harness, "w1");

  harness.respond([fauxAssistantMessage("second")]);
  await harness.runtime.post("coordinator", "@w1 /literal-wake");
  await waitFor(
    () => (harness.prompts.get("w1") ?? []).length,
    (count) => count >= 2,
    "the hand-over's prompt",
  );
  await idle(harness, "w1");

  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0].text, "/literal-brief");
  assert.match(dispatched[1].text, /^#\d+ coordinator in main: @w1 \/literal-wake$/);
  for (const call of dispatched) {
    assert.deepEqual(
      (call.options as { expandPromptTemplates?: boolean }).expandPromptTemplates,
      false,
    );
  }

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const user = transcriptText(session, "user");
  assert.ok(user.includes("/literal-brief"));
  assert.ok(user.some((text) => text.includes("/literal-wake")));
});

test("a settled park waits on its since and a plain settle waits too", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked now"),
  ]);
  await add(harness, { name: "w1", brief: "wait" });
  await idle(harness, "w1");

  harness.respond([fauxAssistantMessage("done")]);
  await add(harness, { name: "w2", brief: "plain" });
  await idle(harness, "w2");

  const w1Row = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );
  assert.equal(w1Row.parkedOn, 1);
  const w2Row = await awaitRow(harness, "w2", (member) => member.state === "waiting");
  assert.equal(w2Row.parkedOn, null);

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const toolResults = transcriptText(session, "toolResult");
  assert.deepEqual(toolResults, ['{"status":"parked","since":1,"mentionsOnly":true}']);
});

test("a monitor that parks with mentions_only: false wakes on an unmentioned post", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
    fauxAssistantMessage("parked for any post"),
  ]);
  await add(harness, { name: "mon", brief: "watch", role: "monitor" });
  await idle(harness, "mon");

  const parked = await awaitRow(
    harness,
    "mon",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );
  assert.equal(parked.parkedOn, 1);
  const session = harness.sessions.get("mon");
  assert.ok(session !== undefined);
  assert.deepEqual(transcriptText(session, "toolResult"), [
    '{"status":"parked","since":1,"mentionsOnly":false}',
  ]);

  harness.respond([fauxAssistantMessage("noticed")]);
  await harness.runtime.post("coordinator", "ops note");
  // The hand-over is dispatched after the post returns, so the turn is polled for before it is
  // awaited: `idle` alone resolves while the session has still started nothing.
  await waitFor(
    () => (harness.prompts.get("mon") ?? []).length,
    (count) => count >= 2,
    "the hand-over's prompt",
  );
  await idle(harness, "mon");

  const dispatched = harness.prompts.get("mon") ?? [];
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].text, /^#\d+ coordinator in main: ops note$/);
});

test("an idle worker wakes once with the post that mentions it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked now"),
  ]);
  await add(harness, { name: "w1", brief: "wait" });
  await idle(harness, "w1");

  let stateAtRequest: string | undefined;
  harness.respond([
    async () => {
      stateAtRequest = (await status(harness)).members.find(
        (member) => member.name === "w1",
      )?.state;
      return fauxAssistantMessage("continued");
    },
  ]);
  await harness.runtime.post("coordinator", "@w1 please continue");
  await idle(harness, "w1");

  assert.equal(stateAtRequest, "working");
  const w1Row = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === null,
  );
  assert.equal(w1Row.parkedOn, null);

  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].text, /^#\d+ coordinator in main: @w1 please continue$/);

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const user = transcriptText(session, "user");
  assert.equal(user.filter((text) => text.includes("please continue")).length, 1);
});

test("a post that arrives before the settle is dispatched once after it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    async () => {
      await harness.runtime.post("coordinator", "@w1 race");
      return fauxAssistantMessage("settling");
    },
    fauxAssistantMessage("woken"),
  ]);
  await add(harness, { name: "w1", brief: "wait" });
  await idle(harness, "w1");

  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const rows = await status(harness);
  assert.equal(row(rows, "w1").parkedOn, null);

  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].text, /^#\d+ coordinator in main: @w1 race$/);

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const user = transcriptText(session, "user");
  assert.equal(user.filter((text) => text.includes("@w1 race")).length, 1);
});

test("a spawn whose session cannot start leaves no partial roster row, workspace, or brief", async (t) => {
  const sessions = new Map<string, AgentSession>();
  const harness = await createSpawnHarness({
    createSession: async (request) => {
      if (request.name === "w2") throw new Error("session init failed");
      const result = await createAgentSession(request.options);
      sessions.set(request.name, result.session);
      return result;
    },
  });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("standing by")]);
  await add(harness, { name: "w1", brief: "stand by" });
  const w1 = sessions.get("w1");
  assert.ok(w1 !== undefined, 'no session recorded for "w1"');
  await w1.waitForIdle();
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const rosterFile = path.join(harness.swarmDir, "roster.json");
  const before = JSON.parse(await readFile(rosterFile, "utf8")) as {
    title: string | null;
    members: Record<string, unknown>[];
  };
  const posted = await readBoardFile(harness.swarmDir);

  await assert.rejects(
    add(harness, { name: "w2", brief: "x", workspace: "share" }),
    (error: Error) => {
      assert.match(error.message, /w2/);
      return error.message.includes("session init failed");
    },
  );

  const after = await readFile(rosterFile, "utf8");
  assert.deepEqual(JSON.parse(after), before);
  assert.equal(after.includes("readSeq"), false, after);
  assert.equal(after.includes("lastPostSeq"), false, after);
  assert.deepEqual(await readBoardFile(harness.swarmDir), posted);
  assert.deepEqual(await worktrees(harness.repo), []);
  await assert.rejects(stat(path.join(harness.swarmDir, "worktrees", "w2")));
});

test("a kill while the brief is posting leaves a killed member and no worktree", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const parked = parkBriefPost(harness);
  const spawning = add(harness, { name: "w1", brief: "work", workspace: "share" });
  // Handle the outcome as it settles, so a spawn that rejects while the test is still parking is
  // observed rather than reported as an unhandled rejection.
  const outcome = spawning.then(
    (value) => ({ spawned: true as const, value }),
    (error: unknown) => ({ spawned: false as const, error }),
  );

  await parked.reached;
  // The brief is at the door and the row still reads `spawning`, which is the window a kill enters.
  assert.equal(harness.runtime.isLive("w1"), true);
  assert.equal(harness.roster.get("w1")?.state, "spawning");
  await harness.orchestrator.kill("coordinator", "w1");
  parked.release();

  const settled = await outcome;
  assert.equal(harness.roster.get("w1")?.state, "killed");
  assert.equal(harness.runtime.isLive("w1"), false);
  assert.equal(harness.runtime.sessionFile("w1"), undefined);
  assert.equal(settled.spawned, false);
  if (!settled.spawned) {
    assert.ok(
      settled.error instanceof SwarmError,
      `expected a SwarmError, got ${String(settled.error)}`,
    );
    assert.match(settled.error.message, /worker "w1" was killed while starting/);
  }

  assert.deepEqual(await worktrees(harness.repo), []);
  await assert.rejects(stat(path.join(harness.swarmDir, "worktrees", "w1")));
  assert.deepEqual(harness.prompts.get("w1"), []);
  const rows = await status(harness);
  assert.equal(
    rows.members.some((member) => member.name === "w1"),
    false,
    JSON.stringify(rows),
  );
  assert.equal(rows.killedCount, 1);
});

test("a kill while the brief is posting resurrects nothing under an inherit workspace", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const parked = parkBriefPost(harness);
  const spawning = add(harness, { name: "w1", brief: "work" });
  const outcome = spawning.then(
    (value) => ({ spawned: true as const, value }),
    (error: unknown) => ({ spawned: false as const, error }),
  );

  await parked.reached;
  assert.equal(harness.roster.get("w1")?.state, "spawning");
  await harness.orchestrator.kill("coordinator", "w1");
  parked.release();

  const settled = await outcome;
  assert.equal(harness.roster.get("w1")?.state, "killed");
  assert.equal(harness.runtime.isLive("w1"), false);
  assert.equal(harness.runtime.sessionFile("w1"), undefined);
  assert.equal(settled.spawned, false);
  if (!settled.spawned) {
    assert.ok(
      settled.error instanceof SwarmError,
      `expected a SwarmError, got ${String(settled.error)}`,
    );
    assert.match(settled.error.message, /worker "w1" was killed while starting/);
  }
});

test("a failed turn returns the worker to waiting and notifies its spawner", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    () => {
      throw new Error("quota exhausted");
    },
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  const w1Row = await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(w1Row.parkedOn, null);
  const post = await waitFor(
    () => lastPost(harness),
    (candidate) => candidate.text.includes("quota exhausted"),
    "the failure notice",
  );
  assert.deepEqual(post.mentions, ["coordinator"]);
  assert.match(post.text, /quota exhausted/);
});

test("a failed turn after its spawner was killed notifies the coordinator", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("lead")]);
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 2 })]),
    fauxAssistantMessage("helper parked"),
  ]);
  await harness.orchestrator.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");
  await awaitRow(harness, "h1", (member) => member.state === "waiting" && member.parkedOn === 2);

  await harness.orchestrator.kill("coordinator", "w1");
  harness.respond([
    () => {
      throw new Error("provider down");
    },
  ]);
  await harness.runtime.post("coordinator", "@h1 go");
  await idle(harness, "h1");

  await awaitRow(harness, "h1", (member) => member.state === "waiting");
  const post = await waitFor(
    () => lastPost(harness),
    (candidate) => candidate.text.includes("provider down"),
    "the failure notice",
  );
  assert.deepEqual(post.mentions, ["coordinator"]);
  assert.match(post.text, /provider down/);
});

test("kill tears down one member and leaves the helper manageable", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })]),
    fauxAssistantMessage("parked now"),
  ]);
  await add(harness, { name: "w1", brief: "wait", workspace: "share" });
  await idle(harness, "w1");
  assert.equal((await status(harness)).members.find((member) => member.name === "w1")?.parkedOn, 1);

  harness.respond([fauxAssistantMessage("helper")]);
  await harness.orchestrator.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");

  const killed = await harness.orchestrator.kill("coordinator", "w1");
  assert.equal(killed.workspace.status, "cleaned");

  const rows = await status(harness);
  // The killed member leaves the table the coordinator reads and is only counted; the roster keeps
  // its row, which is where a by-name action and the board's killed-mention warning still find it.
  assert.equal(
    rows.members.some((member) => member.name === "w1"),
    false,
    JSON.stringify(rows),
  );
  assert.equal(rows.killedCount, 1);
  assert.notEqual(row(rows, "h1").state, "killed");
  await assert.rejects(
    harness.orchestrator.kill("coordinator", "w1"),
    /member "w1" is already killed/,
  );
  assert.deepEqual(await worktrees(harness.repo), []);

  const board = harness.board.readBoard({ member: "coordinator", status: true });
  assert.equal(board.kind, "roster");
  if (board.kind === "roster") {
    // A killed member leaves the live table and is only counted, so its park cannot be read there.
    assert.equal(
      board.members.some((member) => member.name === "w1"),
      false,
    );
    assert.equal(board.killedCount, 1);
  }

  const promptsBefore = harness.prompts.get("w1")?.length ?? 0;
  const receipt = await harness.runtime.post("coordinator", "@w1 still there?");
  assert.deepEqual(receipt.warnings, ["killed mention @w1"]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.prompts.get("w1")?.length, promptsBefore);

  const killedHelper = await harness.orchestrator.kill("coordinator", "h1");
  assert.equal(killedHelper.name, "h1");
  const afterHelpers = await status(harness);
  assert.equal(
    afterHelpers.members.some((member) => member.name === "h1"),
    false,
    JSON.stringify(afterHelpers),
  );
  assert.equal(afterHelpers.killedCount, 2);
});

test("a denied kill changes no roster, board, or park state", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("one")]);
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");
  harness.respond([fauxAssistantMessage("two")]);
  await add(harness, { name: "w2", brief: "peer" });
  await idle(harness, "w2");
  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 3 })]),
    fauxAssistantMessage("parked"),
  ]);
  await harness.orchestrator.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");

  const before = await status(harness);
  const postsBefore = (await readBoardFile(harness.swarmDir)).length;

  await assert.rejects(harness.orchestrator.kill("w1", "w2"), /may not kill/);
  await assert.rejects(harness.orchestrator.kill("w1", "coordinator"), /may not kill/);

  const after = await status(harness);
  assert.deepEqual(
    after.members.map((member) => [member.name, member.state]),
    before.members.map((member) => [member.name, member.state]),
  );
  assert.equal((await readBoardFile(harness.swarmDir)).length, postsBefore);
  assert.equal(row(after, "h1").parkedOn, 3);

  const killed = await harness.orchestrator.kill("w1", "h1");
  assert.equal(killed.name, "h1");
  const final = await status(harness);
  assert.equal(
    final.members.some((member) => member.name === "h1"),
    false,
  );
  assert.equal(final.killedCount, 1);
  assert.equal(row(final, "w2").state, "waiting");
});

test("an unknown model creates no member, workspace, or post", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  await assert.rejects(
    add(harness, { name: "w1", brief: "x", model: "nope/missing", workspace: "share" }),
    /nope\/missing/,
  );

  const rows = await status(harness);
  assert.deepEqual(
    rows.members.map((member) => member.name),
    ["coordinator"],
  );
  assert.deepEqual(await readBoardFile(harness.swarmDir), []);
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("a spawn reports the seq of the brief it posted", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  const added = await harness.orchestrator.add("coordinator", {
    name: "w",
    n: 2,
    brief: "work",
    model: MODEL,
  });
  await idle(harness, "w-1");
  await idle(harness, "w-2");

  const posts = await readBoardFile(harness.swarmDir);
  assert.deepEqual(
    added.members.map((member) => ({ name: member.name, briefSeq: member.briefSeq })),
    [
      { name: "w-1", briefSeq: 1 },
      { name: "w-2", briefSeq: 2 },
    ],
  );
  for (const member of added.members) {
    const brief = posts.filter((post) => post.seq === member.briefSeq);
    assert.equal(brief.length, 1);
    assert.deepEqual(
      { member: brief[0]?.member, text: brief[0]?.text },
      { member: "coordinator", text: `@${member.name} work` },
    );
  }
});

test("tasks and counts spawn one member per name", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("pair one"), fauxAssistantMessage("pair two")]);
  await add(harness, { name: "pair", tasks: ["alpha", "beta"] });
  assert.equal(harness.sessions.has("pair"), false);

  harness.respond([fauxAssistantMessage("team one"), fauxAssistantMessage("team two")]);
  await harness.orchestrator.add("coordinator", {
    name: "team",
    n: 2,
    brief: "same",
    model: MODEL,
  });

  await assert.rejects(add(harness, { name: "both", n: 2, tasks: ["x"] }), /n or tasks/);

  const rows = await status(harness);
  const names = rows.members.map((member) => member.name);
  assert.ok(names.includes("pair-1"));
  assert.ok(names.includes("pair-2"));
  assert.ok(names.includes("team-1"));
  assert.ok(names.includes("team-2"));
  assert.equal(
    names.some((name) => name.startsWith("both")),
    false,
  );

  const texts = (await readBoardFile(harness.swarmDir)).map((post) => post.text);
  assert.ok(texts.includes("@pair-1 alpha"));
  assert.ok(texts.includes("@pair-2 beta"));
  assert.ok(texts.includes("@team-1 same"));
  assert.ok(texts.includes("@team-2 same"));
});

test("a shared brief prefixes each task's target", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("mixed one"), fauxAssistantMessage("mixed two")]);
  await add(harness, { name: "mix", brief: "Audit and report", tasks: ["alpha", "beta"] });

  harness.respond([fauxAssistantMessage("bare one"), fauxAssistantMessage("bare two")]);
  await add(harness, { name: "bare", brief: "", tasks: ["gamma", "delta"] });

  const texts = (await readBoardFile(harness.swarmDir)).map((post) => post.text);
  assert.ok(texts.includes("@mix-1 Audit and report\n\nTarget: alpha"));
  assert.ok(texts.includes("@mix-2 Audit and report\n\nTarget: beta"));
  assert.ok(texts.includes("@bare-1 gamma"));
  assert.ok(texts.includes("@bare-2 delta"));
});

test("a settle's failed row write is reported instead of escaping the event", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await add(harness, { name: "w1", brief: "work" });
  // The settle's `waiting` write is the one a host process would die on: nothing awaits the promise
  // the session's emit starts, so a rejection here used to end the process with the row unwritten.
  const update = harness.roster.update.bind(harness.roster);
  harness.roster.update = (name, patch) => {
    if (patch.state === "waiting") return Promise.reject(new Error("disk is gone"));
    return update(name, patch);
  };

  await idle(harness, "w1");

  const report = await waitFor(
    async () => (await readBoardFile(harness.swarmDir)).at(-1),
    (post) => post?.text.includes("writes unwritten") === true,
    "the settle's failure to be reported",
  );
  assert.match(
    report?.text ?? "",
    /@coordinator worker "w1" left a session event's writes unwritten/,
  );
  assert.match(report?.text ?? "", /disk is gone/);
});

test("dispose waits for a settle's row write before it returns", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await add(harness, { name: "w1", brief: "work" });
  // Park the settle's write so the test can dispose while it is in flight, which is the window a
  // caller closes the swarm directory in.
  const update = harness.roster.update.bind(harness.roster);
  let release: () => void = () => undefined;
  const parked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached: () => void = () => undefined;
  const reaches = new Promise<void>((resolve) => {
    reached = resolve;
  });
  harness.roster.update = async (name, patch) => {
    if (patch.state === "waiting") {
      reached();
      await parked;
    }
    return update(name, patch);
  };

  await idle(harness, "w1");
  await reaches;
  let disposed = false;
  const disposing = harness.runtime.dispose().then(() => {
    disposed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(disposed, false, "dispose returned while a settle's write was still running");

  release();
  await disposing;
  assert.equal(harness.roster.get("w1")?.state, "waiting");
});

test("a batch spawns its workers concurrently under the bound", async (t) => {
  const hold = holdSessions();
  const harness = await createSpawnHarness({
    maxLiveWorkers: 8,
    beforeSession: hold.beforeSession,
  });
  t.after(harness.cleanup);

  const names = Array.from({ length: SPAWN_BOUND + 1 }, (_, index) => `team-${index + 1}`);
  harness.respond(names.map(() => fauxAssistantMessage("fine")));

  const adding = add(harness, { name: "team", n: names.length, brief: "work" });
  // Every session creation is held, so a batch that spawned one name at a time could never show two
  // in flight: reaching two before any session exists is what proves the batch overlaps.
  await waitFor(
    () => harness.sessionsInFlight,
    (open) => open >= 2,
    "two spawns in flight",
  );
  hold.open();
  const added = await adding;
  for (const name of names) await idle(harness, name);

  // Every member comes back, in the order its name was asked for.
  assert.deepEqual(
    added.members.map((member) => member.name),
    names,
  );
  // A batch larger than the bound still never holds more than the bound in flight at once.
  assert.ok(harness.peakSessionsInFlight >= 2, `${harness.peakSessionsInFlight} spawns in flight`);
  assert.ok(
    harness.peakSessionsInFlight <= SPAWN_BOUND,
    `${harness.peakSessionsInFlight} spawns in flight at once`,
  );
  // Each member is briefed exactly once, and the briefs keep the batch's input order, so a member's
  // `briefSeq` still points at its own brief.
  const briefs = (await readBoardFile(harness.swarmDir)).filter(
    (post) => post.member === "coordinator",
  );
  assert.deepEqual(
    briefs.map((post) => post.text),
    names.map((name) => `@${name} work`),
  );
  for (const [index, member] of added.members.entries()) {
    const mine = briefs.filter(
      (post) => post.mentions.length === 1 && post.mentions[0] === member.name,
    );
    assert.equal(mine.length, 1, `@${member.name} was briefed ${mine.length} times`);
    assert.equal(mine[0]?.seq, member.briefSeq);
    assert.equal(member.briefSeq, index + 1);
  }
});

test("a name that fails mid-batch rolls back only its own workspace and session", async (t) => {
  const harness = await createSpawnHarness({
    maxLiveWorkers: 8,
    beforeSession: (name) => {
      if (name === "team-2") throw new Error("session init failed");
    },
  });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("one"), fauxAssistantMessage("three")]);
  await assert.rejects(
    add(harness, { name: "team", n: 3, brief: "work", workspace: "share" }),
    (error: Error) => {
      assert.match(error.message, /worker "team-2" could not start a session: session init failed/);
      return true;
    },
  );
  for (const name of ["team-1", "team-3"]) await idle(harness, name);

  // The name that failed left nothing of its own behind: no row, no session, no workspace, no post.
  const rows = (await status(harness)).members.map((member) => member.name);
  assert.deepEqual(rows, ["coordinator", "team-1", "team-3"]);
  assert.equal(harness.sessions.has("team-2"), false);
  assert.deepEqual([...harness.sessionCreations].sort(), ["team-1", "team-3"]);
  await assert.rejects(stat(path.join(harness.swarmDir, "worktrees", "team-2")));
  assert.equal(harness.sessionsInFlight, 0);

  // The rest of the batch kept what it spawned, exactly as a batch with no failure does.
  const created = await worktrees(harness.repo);
  assert.deepEqual(created.map((target) => path.basename(target)).sort(), ["team-1", "team-3"]);
  const posts = await readBoardFile(harness.swarmDir);
  assert.deepEqual(posts.map((post) => post.text).sort(), ["@team-1 work", "@team-3 work"]);
});

test("a failed spawn keeps the row its unremovable workspace is recorded on", async (t) => {
  const harness = await createSpawnHarness({
    beforeSession: async (name) => {
      if (name !== "team-1") return;
      // A locked worktree is one `workspace.cleanup` cannot remove, so the failed spawn's rollback
      // has a workspace left over while nothing else of the spawn survives.
      await git(harness.repo, [
        "worktree",
        "lock",
        path.join(harness.swarmDir, "worktrees", "team-1"),
      ]);
      throw new Error("session init failed");
    },
  });
  t.after(harness.cleanup);

  await assert.rejects(
    add(harness, { name: "team-1", brief: "work", workspace: "share" }),
    /worker "team-1" could not start a session: session init failed/,
  );

  // The workspace outlived the rollback, so its row is the only record of a Git registration that
  // still exists: dropping it with the failed spawn would orphan that registration for good.
  const target = path.join(harness.swarmDir, "worktrees", "team-1");
  const row = harness.roster.get("team-1");
  assert.ok(row !== undefined, "the failed spawn dropped the row that named its workspace");
  assert.equal(row.state, "killed");
  assert.equal(row.workspaceRecord?.cleanupPending, true);
  assert.equal(harness.sessions.has("team-1"), false);
  assert.equal((await stat(target)).isDirectory(), true);
  assert.deepEqual(await worktrees(harness.repo), [target]);
  // A killed row is counted, never listed, so the failed spawn still looks gone to the coordinator.
  const table = await status(harness);
  assert.deepEqual(
    table.members.map((member) => member.name),
    ["coordinator"],
  );
  assert.equal(table.killedCount, 1);

  // The kept row is what lets the open-time retry finish the removal once the obstacle is gone.
  await git(harness.repo, ["worktree", "unlock", target]);
  await harness.runtime.retryPendingCleanup();
  assert.equal(harness.roster.get("team-1")?.workspaceRecord?.cleanupPending, false);
  await assert.rejects(stat(target));
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("a failing batch starts no further names and reports the lowest index", async (t) => {
  // Three gates: the first holds the pool's whole first round at its session creation, so the batch
  // cannot advance while the test watches; the second lets the higher-index failure happen first;
  // the third holds the names that succeed until both failures are recorded, so "no name starts
  // after a failure" is decided rather than raced.
  let openFirstRound: () => void = () => undefined;
  let openLowIndex: () => void = () => undefined;
  let openRest: () => void = () => undefined;
  const firstRound = new Promise<void>((resolve) => {
    openFirstRound = resolve;
  });
  const lowIndex = new Promise<void>((resolve) => {
    openLowIndex = resolve;
  });
  const rest = new Promise<void>((resolve) => {
    openRest = resolve;
  });
  const harness = await createSpawnHarness({
    maxLiveWorkers: 8,
    beforeSession: async (name) => {
      await firstRound;
      // team-4 is the third name and fails first; team-2 is the first and fails after it, so a batch
      // that reported whichever rejection arrived first would name the wrong worker.
      if (name === "team-4") throw new Error("team-4 failed first");
      if (name === "team-2") {
        await lowIndex;
        throw new Error("team-2 failed later");
      }
      await rest;
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("one"), fauxAssistantMessage("three")]);

  const adding = add(harness, { name: "team", n: 6, brief: "work" });
  await waitFor(
    () => harness.sessionsInFlight,
    (open) => open === SPAWN_BOUND,
    `${SPAWN_BOUND} spawns in flight`,
  );
  openFirstRound();
  // A failed name leaves the roster as its spawn rolls back; the batch records the failure right
  // after that, so waiting for each row is what orders the two failures.
  await waitFor(
    () => harness.roster.get("team-4"),
    (row) => row === undefined,
    "team-4's rollback",
  );
  openLowIndex();
  await waitFor(
    () => harness.roster.get("team-2"),
    (row) => row === undefined,
    "team-2's rollback",
  );
  openRest();

  // Two names failed; the batch reports the lowest index, which is not the first rejection.
  await assert.rejects(adding, /worker "team-2" could not start a session: team-2 failed later/);
  // The pool's first round was the whole batch's spawn set: names 5 and 6 never started.
  assert.deepEqual([...harness.sessionCreations].sort(), ["team-1", "team-3"]);
  assert.deepEqual(
    (await status(harness)).members.map((member) => member.name),
    ["coordinator", "team-1", "team-3"],
  );
});

test("each member of a batch is briefed exactly once", async (t) => {
  const harness = await createSpawnHarness({ maxLiveWorkers: 8 });
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage("alpha"),
    fauxAssistantMessage("beta"),
    fauxAssistantMessage("gamma"),
  ]);
  const added = await add(harness, { name: "team", tasks: ["alpha", "beta", "gamma"] });
  for (const name of ["team-1", "team-2", "team-3"]) await idle(harness, name);

  assert.deepEqual(
    added.members.map((member) => member.name),
    ["team-1", "team-2", "team-3"],
  );
  assert.deepEqual(
    added.members.map((member) => member.briefSeq),
    [1, 2, 3],
  );
  assert.deepEqual(
    (await readBoardFile(harness.swarmDir)).map((post) => post.text),
    ["@team-1 alpha", "@team-2 beta", "@team-3 gamma"],
  );
});

test("a live member's transcript is its in-memory entries and a killed member has none", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);

  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  const live = harness.runtime.liveTranscript("w1");
  assert.ok(live !== undefined, "a live member has no transcript");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined, 'no session recorded for "w1"');
  assert.equal(live.getEntryCount(), session.sessionManager.getEntryCount());
  // The setup entries a spawn writes (model, thinking level, system prompt) are no message, so
  // only the brief and the reply draw.
  assert.deepEqual(drawnLines(live.getEntries()), ["user: work", "assistant: acknowledged"]);
  assert.equal(harness.runtime.isLive("w1"), true);

  await harness.orchestrator.kill("coordinator", "w1");

  assert.equal(harness.runtime.liveTranscript("w1"), undefined);
  assert.equal(harness.runtime.isLive("w1"), false);
  const file = harness.runtime.sessionFile("w1");
  if (file === undefined) throw new Error("the killed member lost its session file");
  assert.ok((await stat(file)).isFile(), file);
});
