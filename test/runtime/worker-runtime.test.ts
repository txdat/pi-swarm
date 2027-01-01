import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSession } from "@earendil-works/pi-coding-agent";
import type { BoardPost } from "../../src/board/board-store.ts";
import { WorkerRuntime } from "../../src/runtime/worker-runtime.ts";
import type { WorkspaceRecord } from "../../src/workspace/workspace-manager.ts";
import { exists } from "../../src/workspace/workspace-manager.ts";
import {
  awaitSilentNotice,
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
const SPAWN_BOUND = 4;

const add = (
  harness: SpawnHarness,
  input: { name: string; brief: string } & Record<string, unknown>,
) =>
  harness.actions.add("coordinator", {
    model: MODEL,
    workspace: "inherit",
    ...input,
  });

const idle = async (harness: SpawnHarness, name: string): Promise<void> => {
  const session = harness.sessions.get(name);
  assert.ok(session !== undefined, `no session recorded for "${name}"`);
  await session.waitForIdle();
};

const status = async (harness: SpawnHarness) => harness.actions.status("coordinator");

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
    (await harness.actions.status("coordinator")).members.find((member) => member.name === name);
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
    { model: w1.model, spawner: w1.spawner, depth: w1.depth, readSeq: w1.readSeq },
    { model: MODEL, spawner: "coordinator", depth: 1, readSeq: 1 },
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
    { member: post.member, text: post.text, mentions: post.mentions },
    { member: "coordinator", text: "@w1 do the thing", mentions: ["w1"] },
  );
  assert.equal(postsAtRequest.length, 1);
});

test("spawn latency keeps its p95 under the 250 ms budget", async (t) => {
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

test("briefs and wakeups are dispatched with prompt templates disabled and #seq prefix", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })])]);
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
  assert.equal(
    dispatched[0].text,
    `/literal-brief\n\nYou are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}, brief: #1).`,
  );
  assert.match(dispatched[1].text, /^#\d+ coordinator: @w1 \/literal-wake$/);
  for (const call of dispatched) {
    assert.deepEqual(
      (call.options as { expandPromptTemplates?: boolean }).expandPromptTemplates,
      false,
    );
  }

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const user = transcriptText(session, "user");
  assert.ok(
    user.some((text) => text.startsWith("/literal-brief\n\n") && text.includes("brief: #1")),
  );
  assert.ok(user.some((text) => text.includes("/literal-wake")));
});

test("explicit swarm_wait keeps its mode while plain settle auto-parks mentions-only", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("done")]);
  await add(harness, { name: "w2", brief: "plain" });
  await idle(harness, "w2");
  await awaitSilentNotice(harness.swarmDir, "w2");

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 3, mentions_only: false })]),
  ]);
  await add(harness, { name: "w1", brief: "wait" });
  await idle(harness, "w1");

  const w1Row = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn === 3,
  );
  assert.equal(w1Row.parkedMode, "anything");

  const w2Row = await awaitRow(harness, "w2", (member) => member.state === "waiting");
  assert.equal(w2Row.parkedOn, 1);
  assert.equal(w2Row.parkedMode, "mentions");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const toolResults = transcriptText(session, "toolResult");
  assert.deepEqual(toolResults, ["parked (since=3, mentions_only=false)"]);
  // The park ended the run: the model was not asked for a closing reply.
  assert.equal(session.messages.at(-1)?.role, "toolResult");
});

test("a monitor that parks with mentions_only: false wakes on an unmentioned post", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
  ]);
  await add(harness, { name: "monitor", brief: "watch" });
  await idle(harness, "monitor");

  const parked = await awaitRow(
    harness,
    "monitor",
    (member) => member.state === "waiting" && member.parkedOn === 1,
  );
  assert.equal(parked.parkedOn, 1);

  harness.respond([fauxAssistantMessage("noticed")]);
  await harness.runtime.post("coordinator", "ops note");
  await waitFor(
    () => (harness.prompts.get("monitor") ?? []).length,
    (count) => count >= 2,
    "the hand-over's prompt",
  );
  await idle(harness, "monitor");

  const dispatched = harness.prompts.get("monitor") ?? [];
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].text, /^#\d+ coordinator: ops note$/);
});

test("an idle worker auto-parks on settle and wakes once on mention", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("first done")]);
  await add(harness, { name: "w1", brief: "wait" });
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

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
    (member) => member.state === "waiting" && member.parkedOn === 3,
  );
  assert.equal(w1Row.parkedMode, "mentions");

  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].text, /^#\d+ coordinator: @w1 please continue$/);
});

test("a post that arrives before the settle is dispatched once after it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    // A second tool call keeps the turn going after the park.
    fauxAssistantMessage([
      fauxToolCall("swarm_wait", { since: 1 }),
      fauxToolCall("read_board", { status: true }),
    ]),
    async () => {
      await harness.runtime.post("coordinator", "@w1 race");
      return fauxAssistantMessage("settling");
    },
    fauxAssistantMessage("settling without reading the notice"),
    fauxAssistantMessage("woken"),
  ]);
  await add(harness, { name: "w1", brief: "wait" });
  await idle(harness, "w1");

  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 2);
  const dispatched = harness.prompts.get("w1") ?? [];
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[1].text, /^#\d+ coordinator: @w1 race$/);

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
  assert.ok(w1 !== undefined);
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
  assert.deepEqual(await readBoardFile(harness.swarmDir), posted);
  assert.deepEqual(await worktrees(harness.repo), []);
  await assert.rejects(stat(path.join(harness.swarmDir, "worktrees", "w2")));
});

test("a kill while the brief is posting leaves a killed member and no worktree", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const parked = parkBriefPost(harness);
  const spawning = add(harness, { name: "w1", brief: "work", workspace: "share" });
  const outcome = spawning.then(
    (value) => ({ spawned: true as const, value }),
    (error: unknown) => ({ spawned: false as const, error }),
  );

  await parked.reached;
  assert.equal(harness.runtime.isLive("w1"), true);
  assert.equal(harness.roster.get("w1")?.state, "spawning");
  await harness.actions.kill("coordinator", "w1");
  parked.release();

  const settled = await outcome;
  assert.equal(harness.roster.get("w1")?.state, "killed");
  assert.equal(harness.runtime.isLive("w1"), false);
  assert.equal(harness.runtime.sessionFile("w1"), undefined);
  assert.equal(settled.spawned, false);
  if (!settled.spawned) {
    assert.ok(settled.error instanceof Error);
    assert.match(settled.error.message, /worker "w1" was killed while starting/);
  }

  assert.deepEqual(await worktrees(harness.repo), []);
  await assert.rejects(stat(path.join(harness.swarmDir, "worktrees", "w1")));
  assert.deepEqual(harness.prompts.get("w1"), []);
  const rows = await status(harness);
  assert.equal(
    rows.members.some((member) => member.name === "w1"),
    false,
  );
  assert.equal(rows.killedCount, 1);
});

test("a kill during spawn that leaves cleanup_pending persists the flag for retryPendingCleanup", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const originalCleanup = harness.workspace.cleanup.bind(harness.workspace);
  // The one removal fails: the abandoned spawn's, which owns it (the kill leaves it to the spawn).
  let failures = 1;
  harness.workspace.cleanup = async (name, record) => {
    if (failures > 0 && name === "w1") {
      failures -= 1;
      return { status: "cleanup_pending", warning: "simulated lock" };
    }
    return originalCleanup(name, record);
  };

  const parked = parkBriefPost(harness);
  const spawning = add(harness, { name: "w1", brief: "work", workspace: "share" });
  const outcome = spawning.then(
    () => ({ spawned: true as const }),
    (error: unknown) => ({ spawned: false as const, error }),
  );

  await parked.reached;
  await harness.actions.kill("coordinator", "w1");
  parked.release();

  const settled = await outcome;
  assert.equal(settled.spawned, false);
  const killedRow = harness.roster.get("w1");
  assert.equal(killedRow?.status, "killed");
  assert.equal(killedRow?.workspaceRecord?.cleanupPending, true);

  await harness.runtime.retryPendingCleanup();
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.cleanupPending, false);
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("kill during revive disposes the reopened session and never resurrects a killed worker", async (t) => {
  let releaseReopen: () => void = () => undefined;
  let reopenStarted: () => void = () => undefined;
  const reopening = new Promise<void>((resolve) => {
    reopenStarted = resolve;
  });
  let interceptReopen = false;

  const harness = await createSpawnHarness({
    createSession: async (request) => {
      if (interceptReopen && request.name === "w1") {
        reopenStarted();
        await new Promise<void>((resolve) => {
          releaseReopen = resolve;
        });
      }
      const result = await createAgentSession(request.options);
      harness.sessions.set(request.name, result.session);
      return result;
    },
  });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("first")]);
  await add(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const sessionFile = harness.roster.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");

  // Simulate reload into stopped state.
  await harness.runtime.dispose();
  await harness.roster.update("w1", { status: "stopped", parkedOn: 1, parkedMode: "mentions" });
  harness.board.park("w1", 1, true);

  interceptReopen = true;
  const posting = harness.runtime.post("coordinator", "@w1 revive");
  await reopening;
  // The kill waits for the reopen to see it before removing the workspace (F39).
  const killing = harness.actions.kill("coordinator", "w1");
  releaseReopen();
  await killing;
  await posting;

  assert.equal(harness.roster.get("w1")?.status, "killed");
  assert.equal(harness.runtime.isLive("w1"), false);
  assert.deepEqual(await worktrees(harness.repo), []);
  const table = await status(harness);
  assert.equal(
    table.members.some((m) => m.name === "w1"),
    false,
  );
  assert.equal(table.killedCount, 1);
  const posts = await readBoardFile(harness.swarmDir);
  assert.equal(
    posts.some((post) => post.text.includes("could not be revived")),
    false,
    JSON.stringify(posts),
  );
});

test("helper workspace inheritance uses spawner's share worktree, never coordinatorCwd", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage("lead working"),
    fauxAssistantMessage("inherit helper"),
    fauxAssistantMessage("share helper"),
  ]);
  const lead = await add(harness, { name: "w1", brief: "lead", workspace: "share" });
  await idle(harness, "w1");
  const leadPath = lead.members[0].workspaceRecord.path;
  assert.notEqual(leadPath, harness.repo);

  const inheritHelper = await harness.actions.add("w1", {
    name: "h-inh",
    brief: "inherit from w1",
    workspace: "inherit",
  });
  await idle(harness, "h-inh");
  assert.equal(inheritHelper.members[0].workspaceRecord.path, leadPath);
  assert.equal(harness.options.get("h-inh")?.cwd, leadPath);

  const shareHelper = await harness.actions.add("w1", {
    name: "h-shr",
    brief: "share from w1",
    workspace: "share",
  });
  await idle(harness, "h-shr");
  assert.notEqual(shareHelper.members[0].workspaceRecord.path, harness.repo);
  assert.notEqual(shareHelper.members[0].workspaceRecord.path, leadPath);
  assert.equal(
    shareHelper.members[0].workspaceRecord.path,
    path.join(harness.swarmDir, "worktrees", "h-shr"),
  );
});

test("group kill kills w-1..w-k and respects helper authorization", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage("1"),
    fauxAssistantMessage("2"),
    fauxAssistantMessage("h1"),
    fauxAssistantMessage("h2"),
    // Each helper's silent-brief notice wakes its spawner; those turns succeed too.
    fauxAssistantMessage("h1 still here"),
    fauxAssistantMessage("h2 still here"),
  ]);
  await add(harness, { name: "w", n: 2, brief: "work", workspace: "share" });
  await idle(harness, "w-1");
  await idle(harness, "w-2");

  // w-1 spawns h-1, w-2 spawns h-2
  await harness.actions.add("w-1", { name: "h-1", brief: "help 1" });
  await idle(harness, "h-1");
  await harness.actions.add("w-2", { name: "h-2", brief: "help 2" });
  await idle(harness, "h-2");

  // w-1 group-kills "h": only h-1 (w-1's helper) is killed; h-2 survives!
  const helperKill = await harness.actions.kill("w-1", "h");
  assert.deepEqual(
    helperKill.killed.map((k) => k.name),
    ["h-1"],
  );
  assert.equal(harness.roster.get("h-1")?.status, "killed");
  assert.equal(harness.roster.get("h-2")?.status, "active");

  // w-2 cannot group-kill "w" because w-2 owns neither w-1 nor w-2.
  await assert.rejects(harness.actions.kill("w-2", "w"), /may not kill/);

  // coordinator group-kills "w": both w-1 and w-2 are killed; w-2's worktree stays while its
  // live inherit helper h-2 still uses it.
  const groupKill = await harness.actions.kill("coordinator", "w");
  assert.deepEqual(
    groupKill.killed.map((k) => k.name),
    ["w-1", "w-2"],
  );
  const kept = await worktrees(harness.repo);
  assert.equal(kept.length, 1);
  assert.match(kept[0] ?? "", /worktrees\/w-2$/);
  const table = await status(harness);
  assert.deepEqual(
    table.members.map((m) => m.name),
    ["coordinator", "h-2"],
  );
  assert.equal(table.killedCount, 3);
  await harness.actions.kill("coordinator", "h-2");
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("rejected prompt failWorker is tracked and drained by shutdown", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("standing by")]);
  await add(harness, { name: "w1", brief: "stand by" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  session.prompt = () => Promise.reject(new Error("prompt crashed"));

  let abortEntered: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    abortEntered = resolve;
  });
  let releaseAbort: () => void = () => undefined;
  const abortGate = new Promise<void>((resolve) => {
    releaseAbort = resolve;
  });
  t.after(releaseAbort);
  const origAbort = session.abort.bind(session);
  let gated = true;
  session.abort = async () => {
    if (gated) {
      gated = false;
      abortEntered();
      await abortGate;
    }
    return origAbort();
  };

  await harness.runtime.post("coordinator", "@w1 go");
  await entered;

  let shutDown = false;
  const shutting = harness.runtime.shutdown(500).then(() => {
    shutDown = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(shutDown, false, "shutdown returned while failWorker was still running");

  releaseAbort();
  await shutting;
  assert.equal(shutDown, true);
});

test("a failed turn returns the worker to waiting, auto-parks, and notifies its spawner", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  // Pi's own agent retry is off so the retryable error surfaces as a failed turn at once
  // instead of being retried inside the turn.
  await writeFile(
    path.join(harness.agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false } }),
  );
  harness.respond([
    () => {
      throw new Error("429 rate limit exceeded");
    },
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  const w1Row = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn !== null,
  );
  assert.equal(w1Row.parkedOn, 2);
  const post = await waitFor(
    () => lastPost(harness),
    (candidate) => candidate.text.includes("429 rate limit exceeded"),
    "the failure notice",
  );
  assert.deepEqual(post.mentions, ["coordinator"]);
  assert.match(post.text, /429 rate limit exceeded/);
});

test("an anything-park wake turn that fails non-retryably stops in anything mode and revives on a plain post", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
  ]);
  await add(harness, { name: "w1", brief: "watch" });
  await idle(harness, "w1");
  const parked = await awaitRow(
    harness,
    "w1",
    (member) => member.state === "waiting" && member.parkedOn !== null,
  );
  assert.equal(parked.parkedMode, "anything");

  // A plain post wakes the anything park; that turn fails non-retryably (out of quota).
  harness.respond([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage:
        '429: {"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}',
    }),
  ]);
  await harness.runtime.post("coordinator", "plain news, no mention");
  const stopped = await waitFor(
    () => harness.roster.get("w1"),
    (member) => member?.status === "stopped",
    "w1 to stop after the quota failure",
  );
  assert.equal(stopped?.parkedMode, "anything");
  const notice = await waitFor(
    () => lastPost(harness),
    (candidate) => candidate.text.includes("failed and stopped"),
    "the stopped notice",
  );
  assert.match(notice.text, /switching its model keeps it stopped until mentioned/);

  // The persisted anything park revives the worker on the next plain post, no mention needed.
  // (The harness resets its prompt log per session, so the revival session counts from zero.)
  harness.respond([fauxAssistantMessage("back")]);
  await harness.runtime.post("coordinator", "another plain post");
  await waitFor(
    () => harness.prompts.get("w1")?.length ?? 0,
    (count) => count === 1,
    "the revival prompt",
  );
  const revivalPrompt = harness.prompts.get("w1")?.at(-1)?.text ?? "";
  assert.ok(revivalPrompt.includes("another plain post"), revivalPrompt);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
});

test("a worker whose brief turn settles without posting notifies its spawner once", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("my result, as a reply only")]);
  await add(harness, { name: "w1", brief: "review" });
  await idle(harness, "w1");

  const notice = await waitFor(
    () => lastPost(harness),
    (candidate) => candidate.member === "w1",
    "the silent-worker notice",
  );
  assert.deepEqual(notice.mentions, ["coordinator"]);
  assert.match(notice.text, /worker "w1" ended its turn without posting a result/);
  const w1Row = await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(w1Row.parkedOn, 1);
  assert.equal(w1Row.parkedMode, "mentions");

  harness.respond([fauxAssistantMessage("still only a reply")]);
  await harness.runtime.post("coordinator", "@w1 post your result");
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 3);
  assert.equal(
    (await readBoardFile(harness.swarmDir)).filter((post) => post.member === "w1").length,
    1,
  );
});

test("a worker that posts its result, or parks itself, sends no silent-worker notice", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator [done] ok" })]),
    fauxAssistantMessage("posted"),
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 3 })])]);
  await add(harness, { name: "w2", brief: "wait for a mention" });
  await idle(harness, "w2");
  await awaitRow(harness, "w2", (member) => member.state === "waiting");

  const posts = await readBoardFile(harness.swarmDir);
  assert.deepEqual(
    posts.filter((post) => post.member !== "coordinator").map((post) => post.text),
    ["@coordinator [done] ok"],
  );
});

test("a worker's standalone [done] post ends its turn without another model turn, and a mention still wakes it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] result" })]),
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  assert.equal(session.messages.at(-1)?.role, "toolResult");
  assert.equal(session.state.messages.filter((message) => message.role === "assistant").length, 1);
  const parked = await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.notEqual(parked.parkedOn, null);
  const posts = await readBoardFile(harness.swarmDir);
  assert.deepEqual(
    posts.filter((post) => post.member === "w1").map((post) => post.text),
    ["[done] result"],
  );
  assert.equal(
    posts.some((post) => post.text.includes("without posting a result")),
    false,
  );

  harness.respond([fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] woken" })])]);
  await harness.runtime.post("coordinator", "@w1 follow up");
  await waitFor(
    () => harness.prompts.get("w1")?.length ?? 0,
    (count) => count === 2,
    "the follow-up prompt",
  );
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const after = await readBoardFile(harness.swarmDir);
  assert.deepEqual(
    after.filter((post) => post.member === "w1").map((post) => post.text),
    ["[done] result", "[done] woken"],
  );
});

test("a helper's unmentioned [done] result wakes its parked spawner once, with the post (#144)", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator on it" })]),
    fauxAssistantMessage("ok"),
  ]);
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn !== null);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] helper result" })]),
    fauxAssistantMessage("ok"),
  ]);
  await harness.actions.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");
  const result = await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.member === "h1"),
    "the helper's result",
  ).then((posts) => posts.find((post) => post.member === "h1"));
  assert.ok(result !== undefined);
  assert.deepEqual(result.mentions, []);

  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn !== null);
  await idle(harness, "w1");
  const w1 = harness.sessions.get("w1");
  assert.ok(w1 !== undefined);
  const delivered = transcriptText(w1, "user").filter((text) =>
    text.includes(`#${result.seq} h1: [done] helper result`),
  );
  assert.equal(delivered.length, 1);
  const posts = await readBoardFile(harness.swarmDir);
  assert.equal(
    posts.some((post) => post.text.includes("without posting a result")),
    false,
  );
});

test("a helper's long [done] result reaches its spawner whole, while the board keeps the stub", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator on it" })]),
    fauxAssistantMessage("ok"),
  ]);
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn !== null);

  const report = `[done] ${"r".repeat(3000)} report-tail`;
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: report })]),
    fauxAssistantMessage("ok"),
  ]);
  await harness.actions.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");
  const result = await waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.member === "h1"),
    "the helper's result",
  ).then((posts) => posts.find((post) => post.member === "h1"));
  assert.ok(result !== undefined);
  assert.match(result.text, /^\[done\] read .*notes/);

  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn !== null);
  await idle(harness, "w1");
  const w1 = harness.sessions.get("w1");
  assert.ok(w1 !== undefined);
  const delivered = transcriptText(w1, "user").filter((text) =>
    text.includes(`#${result.seq} h1: ${report}`),
  );
  assert.equal(delivered.length, 1);
});

test("a failure report over MAX_POST_CHARS keeps its full text in a note", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const reason = `quota exhausted ${"z".repeat(2500)} tail-marker`;
  harness.respond([
    () => {
      throw new Error(reason);
    },
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  const post = await waitFor(
    () => lastPost(harness),
    (candidate) => candidate.member === "w1",
    "the failure notice",
  );
  const note = path.join(harness.swarmDir, "notes", `${post.seq}.md`);
  assert.equal(post.text, `@coordinator read ${note}`);
  assert.deepEqual(post.mentions, ["coordinator"]);
  const full = await readFile(note, "utf8");
  assert.match(full, /^@coordinator worker "w1" failed and stopped: quota exhausted/);
  assert.match(full, /tail-marker/);
});

test("a failed turn after its spawner was killed notifies the coordinator", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("lead")]);
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 3 })])]);
  await harness.actions.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");
  await awaitRow(harness, "h1", (member) => member.state === "waiting" && member.parkedOn === 3);

  await harness.actions.kill("coordinator", "w1");
  harness.respond([
    () => {
      throw new Error("provider down");
    },
  ]);
  await harness.runtime.post("coordinator", "@h1 go");
  await idle(harness, "h1");

  await awaitRow(harness, "h1", (member) => member.state === "stopped");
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

  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1 })])]);
  await add(harness, { name: "w1", brief: "wait", workspace: "share" });
  await idle(harness, "w1");
  assert.equal((await status(harness)).members.find((member) => member.name === "w1")?.parkedOn, 1);

  harness.respond([fauxAssistantMessage("helper")]);
  await harness.actions.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");

  const killed = (await harness.actions.kill("coordinator", "w1")).killed[0];
  assert.equal(killed?.workspace.status, "cleanup_pending");
  assert.equal((await worktrees(harness.repo)).length, 1);

  const rows = await status(harness);
  assert.equal(
    rows.members.some((member) => member.name === "w1"),
    false,
  );
  assert.equal(rows.killedCount, 1);
  assert.notEqual(row(rows, "h1").state, "killed");
  await assert.rejects(harness.actions.kill("coordinator", "w1"), /member "w1" is already killed/);

  const receipt = await harness.runtime.post("coordinator", "@w1 still there?");
  assert.deepEqual(receipt.warnings, ["killed mention @w1"]);

  const killedHelper = (await harness.actions.kill("coordinator", "h1")).killed[0];
  assert.equal(killedHelper?.name, "h1");
  assert.deepEqual(await worktrees(harness.repo), []);
  const afterHelpers = await status(harness);
  assert.equal(afterHelpers.killedCount, 2);
});

test("a denied kill changes no roster, board, or park state", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("one")]);
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  harness.respond([fauxAssistantMessage("two")]);
  await add(harness, { name: "w2", brief: "peer" });
  await idle(harness, "w2");
  await awaitSilentNotice(harness.swarmDir, "w2");
  harness.respond([fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 5 })])]);
  await harness.actions.add("w1", { name: "h1", brief: "help", model: MODEL });
  await idle(harness, "h1");

  const before = await status(harness);
  const postsBefore = (await readBoardFile(harness.swarmDir)).length;

  await assert.rejects(harness.actions.kill("w1", "w2"), /may not kill/);
  await assert.rejects(harness.actions.kill("w1", "coordinator"), /may not kill/);

  const after = await status(harness);
  assert.deepEqual(
    after.members.map((member) => [member.name, member.state]),
    before.members.map((member) => [member.name, member.state]),
  );
  assert.equal((await readBoardFile(harness.swarmDir)).length, postsBefore);
  assert.equal(row(after, "h1").parkedOn, 5);

  const killed = (await harness.actions.kill("w1", "h1")).killed[0];
  assert.equal(killed?.name, "h1");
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

test("title, models, scopedModels, and allModels respect caller permissions and scopes", async (t) => {
  const harness = await createSpawnHarness({
    scopedModels: () => [{ provider: "faux", id: "faux-1" }],
    allModels: () => [
      { provider: "faux", id: "faux-1" },
      { provider: "faux", id: "faux-2" },
      { provider: "extra", id: "faux-3" },
    ],
  });
  t.after(harness.cleanup);

  assert.deepEqual(await harness.actions.models("coordinator"), {
    all: false,
    current: "faux/faux-1",
    models: ["faux/faux-1"],
  });
  assert.deepEqual(await harness.actions.models("coordinator", { all: true }), {
    all: true,
    current: "faux/faux-1",
    models: ["extra/faux-3", "faux/faux-1", "faux/faux-2"],
  });
  assert.deepEqual(await harness.actions.title("coordinator", "  Refactor  "), {
    title: "Refactor",
  });

  harness.respond([fauxAssistantMessage("ok")]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await assert.rejects(harness.actions.title("w1", "Hack"), /may not set the swarm title/);
});

test("a spawn reports the seq of the brief it posted", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  const added = await harness.actions.add("coordinator", {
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
  await add(harness, { name: "pair", brief: "work", tasks: ["alpha", "beta"] });
  assert.equal(harness.sessions.has("pair"), false);

  harness.respond([fauxAssistantMessage("team one"), fauxAssistantMessage("team two")]);
  await harness.actions.add("coordinator", {
    name: "team",
    n: 2,
    brief: "same",
    model: MODEL,
  });

  await assert.rejects(
    add(harness, { name: "both", brief: "go", n: 2, tasks: ["x"] }),
    /n or tasks/,
  );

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
  assert.ok(texts.includes("@pair-1 work\n\nTarget: alpha"));
  assert.ok(texts.includes("@pair-2 work\n\nTarget: beta"));
  assert.ok(texts.includes("@team-1 same"));
  assert.ok(texts.includes("@team-2 same"));
});

test("a shared brief prefixes each task's target", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("mixed one"), fauxAssistantMessage("mixed two")]);
  await add(harness, { name: "mix", brief: "Audit and report", tasks: ["alpha", "beta"] });

  const texts = (await readBoardFile(harness.swarmDir)).map((post) => post.text);
  assert.ok(texts.includes("@mix-1 Audit and report\n\nTarget: alpha"));
  assert.ok(texts.includes("@mix-2 Audit and report\n\nTarget: beta"));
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
  await waitFor(
    () => harness.sessionsInFlight,
    (open) => open >= 2,
    "two spawns in flight",
  );
  hold.open();
  const added = await adding;
  for (const name of names) await idle(harness, name);

  assert.deepEqual(
    added.members.map((member) => member.name),
    names,
  );
  assert.ok(harness.peakSessionsInFlight >= 2, `${harness.peakSessionsInFlight} spawns in flight`);
  assert.ok(
    harness.peakSessionsInFlight <= SPAWN_BOUND,
    `${harness.peakSessionsInFlight} spawns in flight at once`,
  );
  const briefs = (await readBoardFile(harness.swarmDir)).filter(
    (post) => post.member === "coordinator",
  );
  assert.deepEqual(
    briefs.map((post) => post.text),
    names.map((name) => `@${name} work`),
  );
  // Briefs post in input order; silent-worker notices from early members may land between them.
  let previous = 0;
  for (const member of added.members) {
    const mine = briefs.filter(
      (post) => post.mentions.length === 1 && post.mentions[0] === member.name,
    );
    assert.equal(mine.length, 1);
    assert.equal(mine[0]?.seq, member.briefSeq);
    assert.ok((member.briefSeq ?? 0) > previous, `${member.name} briefed out of input order`);
    previous = member.briefSeq ?? 0;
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
  const added = await add(harness, { name: "team", n: 3, brief: "work", workspace: "share" });
  assert.deepEqual(
    added.members.map((member) => member.name),
    ["team-1", "team-3"],
  );
  assert.equal(added.failed?.length, 1);
  assert.equal(added.failed?.[0]?.name, "team-2");
  assert.match(
    added.failed?.[0]?.error ?? "",
    /worker "team-2" could not start a session: session init failed/,
  );
  for (const name of ["team-1", "team-3"]) await idle(harness, name);

  const rows = (await status(harness)).members.map((member) => member.name);
  assert.deepEqual(rows, ["coordinator", "team-1", "team-3"]);
  assert.equal(harness.sessions.has("team-2"), false);
  assert.deepEqual([...harness.sessionCreations].sort(), ["team-1", "team-3"]);
  await assert.rejects(stat(path.join(harness.swarmDir, "worktrees", "team-2")));
  assert.equal(harness.sessionsInFlight, 0);

  const created = await worktrees(harness.repo);
  assert.deepEqual(created.map((target) => path.basename(target)).sort(), ["team-1", "team-3"]);
  const briefs = (await readBoardFile(harness.swarmDir)).filter(
    (post) => post.member === "coordinator",
  );
  assert.deepEqual(briefs.map((post) => post.text).sort(), ["@team-1 work", "@team-3 work"]);
});

test("a failed spawn keeps the row its unremovable workspace is recorded on", async (t) => {
  const harness = await createSpawnHarness({
    beforeSession: async (name) => {
      if (name !== "team-1") return;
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

  const target = path.join(harness.swarmDir, "worktrees", "team-1");
  const row = harness.roster.get("team-1");
  assert.ok(row !== undefined);
  assert.equal(row.state, "killed");
  assert.equal(row.workspaceRecord?.cleanupPending, true);
  assert.equal(harness.sessions.has("team-1"), false);
  assert.equal((await stat(target)).isDirectory(), true);
  assert.deepEqual(await worktrees(harness.repo), [target]);
  const table = await status(harness);
  assert.deepEqual(
    table.members.map((member) => member.name),
    ["coordinator"],
  );
  assert.equal(table.killedCount, 1);

  await git(harness.repo, ["worktree", "unlock", target]);
  await harness.runtime.retryPendingCleanup();
  assert.equal(harness.roster.get("team-1")?.workspaceRecord?.cleanupPending, false);
  await assert.rejects(stat(target));
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("a failing batch starts no further names and reports the lowest index", async (t) => {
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

  const added = await adding;
  assert.deepEqual(
    added.members.map((member) => member.name),
    ["team-1", "team-3"],
  );
  assert.equal(added.failed?.[0]?.name, "team-2");
  assert.match(
    added.failed?.[0]?.error ?? "",
    /worker "team-2" could not start a session: team-2 failed later/,
  );
  assert.deepEqual(added.skipped, ["team-5", "team-6"]);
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
  const added = await add(harness, {
    name: "team",
    brief: "do",
    tasks: ["alpha", "beta", "gamma"],
  });
  for (const name of ["team-1", "team-2", "team-3"]) await idle(harness, name);

  assert.deepEqual(
    added.members.map((member) => member.name),
    ["team-1", "team-2", "team-3"],
  );
  const briefs = (await readBoardFile(harness.swarmDir)).filter(
    (post) => post.member === "coordinator",
  );
  assert.deepEqual(
    added.members.map((member) => member.briefSeq),
    briefs.map((post) => post.seq),
  );
  assert.deepEqual(
    briefs.map((post) => post.text),
    ["@team-1 do\n\nTarget: alpha", "@team-2 do\n\nTarget: beta", "@team-3 do\n\nTarget: gamma"],
  );
});

test("a mention the worker reads with read_board during its turn starts no second turn", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    async () => {
      await harness.runtime.post("coordinator", "@w1 mid-turn note");
      return fauxAssistantMessage([fauxToolCall("read_board", { since: 1 })]);
    },
    fauxAssistantMessage("read it, done"),
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 2);

  assert.equal((harness.prompts.get("w1") ?? []).length, 1);

  // An unread mention still starts exactly one turn.
  harness.respond([fauxAssistantMessage("took it")]);
  await harness.runtime.post("coordinator", "@w1 next");
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 4);
  const dispatched = (harness.prompts.get("w1") ?? []).map((entry) => entry.text);
  assert.deepEqual(dispatched.slice(1), ["#4 coordinator: @w1 next"]);
});

test("a mid-turn mention the worker's read_board skipped is still delivered after the turn", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    async () => {
      await harness.runtime.post("coordinator", "@w1 skipped request");
      await harness.runtime.post("coordinator", "later note");
      return fauxAssistantMessage([fauxToolCall("read_board", { seqs: [3] })]);
    },
    fauxAssistantMessage("brief done"),
    fauxAssistantMessage("handled the request"),
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn !== null);

  const dispatched = (harness.prompts.get("w1") ?? []).map((entry) => entry.text);
  assert.deepEqual(dispatched.slice(1), ["#2 coordinator: @w1 skipped request"]);
});

test("a swarm_wait whose since skips a mid-turn mention returns it instead of losing or duplicating it", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    async () => {
      await harness.runtime.post("coordinator", "@w1 skipped request");
      await harness.runtime.post("coordinator", "later note");
      return fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 3 })]);
    },
    fauxAssistantMessage("brief done"),
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const result = session.messages.find(
    (message) => message.role === "toolResult" && message.toolName === "swarm_wait",
  );
  assert.ok(result !== undefined);
  assert.match(
    result.role === "toolResult" ? JSON.stringify(result.content) : "",
    /#2 coordinator: @w1 skipped request/,
  );
  assert.equal(harness.board.counters("w1").readSeq, 2);
  assert.equal((harness.prompts.get("w1") ?? []).length, 1);
  // A wait that returned posts leaves the turn running so the model can act on them.
  assert.deepEqual(transcriptText(session, "assistant").at(-1), "brief done");
});

test("a read mention in an anything-mode turn does not keep the worker watching", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("swarm_wait", { since: 1, mentions_only: false })]),
  ]);
  await add(harness, { name: "w1", brief: "watch" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  // Woken by an unmentioned post; a mention lands mid-turn and is read with read_board.
  harness.respond([
    async () => {
      await harness.runtime.post("coordinator", "@w1 mid-turn");
      return fauxAssistantMessage([fauxToolCall("read_board", { since: 2 })]);
    },
    fauxAssistantMessage("read it"),
  ]);
  await harness.runtime.post("coordinator", "plain");
  await waitFor(
    () => (harness.prompts.get("w1") ?? []).length,
    (count) => count >= 2,
    "the anything-mode wake",
  );
  await idle(harness, "w1");
  await awaitSilentNotice(harness.swarmDir, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 3);

  // A later mention starts one turn; an unmentioned post during it must not start another.
  harness.respond([
    async () => {
      await harness.runtime.post("coordinator", "unrelated note");
      return fauxAssistantMessage("took it");
    },
    fauxAssistantMessage("an extra turn"),
  ]);
  await harness.runtime.post("coordinator", "@w1 next");
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 6);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await idle(harness, "w1");

  const dispatched = (harness.prompts.get("w1") ?? []).map((entry) => entry.text);
  assert.deepEqual(dispatched.slice(1), ["#2 coordinator: plain", "#5 coordinator: @w1 next"]);
});

test("a wake for a post an idle worker already read parks it again without a turn", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("brief done")]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 1);

  await harness.runtime.post("coordinator", "plain");
  harness.board.advanceReadSeq("w1", 2);
  const read = harness.board.post(2);
  assert.ok(read !== undefined);
  await harness.runtime.wake("w1", [read]);
  await idle(harness, "w1");

  assert.equal((harness.prompts.get("w1") ?? []).length, 1);
  assert.equal(harness.board.isParked("w1"), true);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
});

test("a mention landing during roster.update after receipt.seq is caught in the spawn window", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const originalUpdate = harness.roster.update.bind(harness.roster);
  let intercepted = false;
  harness.roster.update = async (name, patch) => {
    const result = await originalUpdate(name, patch);
    if (!intercepted && name === "w1" && patch.sessionFile !== undefined) {
      intercepted = true;
      await harness.runtime.post("coordinator", "@w1 late window note");
    }
    return result;
  };

  harness.respond([fauxAssistantMessage("brief done"), fauxAssistantMessage("late note done")]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 2);

  const dispatched = (harness.prompts.get("w1") ?? []).map((entry) => entry.text);
  assert.equal(dispatched.length, 2);
  assert.match(dispatched[0], /^work\n\nYou are "w1" \(spawner: coordinator, .+, brief: #1\)\.$/);
  assert.equal(dispatched[1], "#2 coordinator: @w1 late window note");
});

test("a spawn-window mention above the brief that the brief turn reads starts no second turn", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const originalUpdate = harness.roster.update.bind(harness.roster);
  let intercepted = false;
  harness.roster.update = async (name, patch) => {
    const result = await originalUpdate(name, patch);
    if (!intercepted && name === "w1" && patch.sessionFile !== undefined) {
      intercepted = true;
      await harness.runtime.post("coordinator", "@w1 late");
    }
    return result;
  };

  harness.respond([
    fauxAssistantMessage([fauxToolCall("read_board", { since: 1 })]),
    fauxAssistantMessage("read it"),
    fauxAssistantMessage("an extra turn"),
  ]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting" && member.parkedOn === 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await idle(harness, "w1");

  assert.equal((harness.prompts.get("w1") ?? []).length, 1);
});

test("killed worker name can be reused after cleanup and blocks while cleanupPending is true", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("first run")]);
  await add(harness, { name: "w1", brief: "first" });
  await idle(harness, "w1");
  await harness.actions.kill("coordinator", "w1");

  harness.respond([fauxAssistantMessage("second run")]);
  const reused = await add(harness, { name: "w1", brief: "second" });
  await idle(harness, "w1");
  assert.equal(reused.members[0]?.name, "w1");

  await harness.actions.kill("coordinator", "w1");
  await harness.roster.update("w1", {
    workspaceRecord: {
      mode: "share",
      path: path.join(harness.swarmDir, "worktrees", "w1"),
      managed: true,
      cleanupPending: true,
      repoRoot: harness.repo,
    },
  });
  await assert.rejects(add(harness, { name: "w1", brief: "blocked" }), /cleanup is still pending/);
});

test("WorkerRuntime.open reuses cached default ModelRuntime per agentDir", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const rt1 = await WorkerRuntime.open({
    swarmDir: harness.swarmDir,
    coordinatorCwd: harness.repo,
    roster: harness.roster,
    board: harness.board,
    workspace: harness.workspace,
    agentDir: harness.agentDir,
  });
  const rt2 = await WorkerRuntime.open({
    swarmDir: harness.swarmDir,
    coordinatorCwd: harness.repo,
    roster: harness.roster,
    board: harness.board,
    workspace: harness.workspace,
    agentDir: harness.agentDir,
  });
  const scope = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;
  const symbol = Symbol.for("pi-swarm.modelRuntimeCache");
  assert.equal(scope[symbol]?.has(harness.agentDir) ?? false, false, "open created a runtime");
  await assert.rejects(rt1.switchModel("coordinator", "coordinator", "nope/none"), /unknown model/);
  await assert.rejects(rt2.switchModel("coordinator", "coordinator", "nope/none"), /unknown model/);
  const cache = scope[symbol];
  assert.ok(cache !== undefined);
  assert.equal(cache.has(harness.agentDir), true);
  await rt1.dispose();
  await rt2.dispose();
});

test("spawn brief longer than MAX_POST_CHARS is posted to the board untruncated with trailing mentions intact", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("done"), fauxAssistantMessage("done2")]);

  await add(harness, { name: "w2", brief: "helper" });
  await idle(harness, "w2");
  await awaitSilentNotice(harness.swarmDir, "w2");

  const longBrief = `${"x".repeat(2400)} end @w2`;
  const added = await add(harness, { name: "w1", brief: longBrief });
  await idle(harness, "w1");

  assert.deepEqual(added.members[0]?.briefWarnings, []);
  const posts = await readBoardFile(harness.swarmDir);
  assert.equal(posts[2]?.text, `@w1 ${longBrief}`);
  assert.deepEqual(posts[2]?.mentions, ["w1", "w2"]);
  assert.equal(
    harness.prompts.get("w1")?.[0]?.text,
    `${longBrief}\n\nYou are "w1" (spawner: coordinator, workspace: inherit ${harness.repo}, brief: #3).`,
  );
});

test("board post failure during spawn cleans up session, workspace, and roster with no orphan", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const originalPost = harness.board.postMessage.bind(harness.board);
  let failOnce = true;
  harness.board.postMessage = async (input) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("disk full on brief");
    }
    return originalPost(input);
  };

  await assert.rejects(
    add(harness, { name: "w1", brief: "work", workspace: "share" }),
    /disk full on brief/,
  );

  assert.equal(harness.roster.get("w1"), undefined);
  assert.equal(harness.runtime.isLive("w1"), false);
  await assert.rejects(stat(path.join(harness.swarmDir, "worktrees", "w1")));
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("two concurrent swarm(add) calls at maxLiveWorkers - 1 allow only one to succeed", async (t) => {
  let releaseCreate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let inCreate = 0;
  const harness = await createSpawnHarness({
    maxLiveWorkers: 1,
    beforeSession: async () => {
      inCreate += 1;
      if (inCreate === 1) await gate;
    },
  });
  t.after(() => {
    releaseCreate();
    return harness.cleanup();
  });

  harness.respond([fauxAssistantMessage("ok")]);
  const p1 = add(harness, { name: "w1", brief: "first" });
  const p2 = add(harness, { name: "w2", brief: "second" });
  const both = Promise.allSettled([p1, p2]);

  // Let w1 enter session creation, then release it.
  await waitFor(
    () => inCreate,
    (n) => n >= 1,
    "first spawn entered session creation",
  );
  releaseCreate();

  const results = await both;
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match((rejected[0] as PromiseRejectedResult).reason.message, /maxLiveWorkers 1/);
  await idle(harness, "w1");
});

test("shutdown(timeoutMs) returns within deadline even when a tracked handler hangs", async (t) => {
  const harness = await createSpawnHarness();
  let releaseWait: () => void = () => undefined;
  const hungWait = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });
  t.after(() => {
    releaseWait();
    return harness.cleanup();
  });
  harness.respond([fauxAssistantMessage("ready")]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  // Make waitForIdle hang across shutdown(60), then release it in t.after for cleanup().
  session.waitForIdle = () => hungWait;
  session.prompt = () => Promise.reject(new Error("boom"));

  await harness.runtime.post("coordinator", "@w1 trigger hang");
  await new Promise((resolve) => setTimeout(resolve, 20));

  const startedAt = performance.now();
  await harness.runtime.shutdown(60);
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed < 1000, `shutdown hung for ${elapsed} ms`);
});

test("swarm(add) surfaces dirty parent warning in briefWarnings without mutating WorkspaceRecord", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(harness.repo, "dirty.txt"), "uncommitted");

  harness.respond([fauxAssistantMessage("working")]);
  const spawned = await harness.actions.add("coordinator", {
    name: "w1",
    workspace: "share",
    brief: "work on HEAD",
    model: MODEL,
  });
  await idle(harness, "w1");

  const warnings = spawned.members[0]?.briefWarnings ?? [];
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 uncommitted change\(s\); worker sees HEAD only/);
  assert.deepEqual(Object.keys(harness.roster.get("w1")?.workspaceRecord ?? {}).sort(), [
    "cleanupPending",
    "managed",
    "mode",
    "path",
    "repoRoot",
  ]);
});

test("a 60-post blast reaches a worker as at most 25 posts plus an omission hint", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ready"), fauxAssistantMessage("read")]);
  await add(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");

  await Promise.all(
    Array.from({ length: 60 }, (_, index) => harness.runtime.post("coordinator", `@w1 n${index}`)),
  );
  await idle(harness, "w1");

  const prompt = harness.prompts.get("w1")?.at(-1)?.text ?? "";
  assert.equal(prompt.split("\n").filter((line) => line.startsWith("#")).length, 25);
  assert.match(prompt, /35 older matching posts omitted/);
});

test("a killed spawner stops its batch before the next helper", async (t) => {
  const hold = holdSessions();
  const harness = await createSpawnHarness({
    maxLiveWorkers: 10,
    beforeSession: (name) => (name === "w1" ? undefined : hold.beforeSession(name)),
  });
  t.after(harness.cleanup);
  harness.respond(Array.from({ length: 8 }, () => fauxAssistantMessage("ok")));
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");

  const adding = harness.actions.add("w1", { name: "h", n: 6, brief: "help" });
  await waitFor(
    () => harness.sessionsInFlight,
    (open) => open === SPAWN_BOUND,
    "a full batch window",
  );
  await harness.actions.kill("coordinator", "w1");
  hold.open();
  const added = await adding;

  assert.deepEqual(added.skipped, ["h-5", "h-6"]);
  assert.equal(harness.roster.get("h-5"), undefined);
  assert.equal(harness.roster.get("h-6"), undefined);
});

test("a killed name is not reused while its helpers live", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond(Array.from({ length: 3 }, () => fauxAssistantMessage("ok")));
  await add(harness, { name: "w1", brief: "lead" });
  await idle(harness, "w1");
  await harness.actions.add("w1", { name: "h1", brief: "help" });
  await idle(harness, "h1");
  await harness.actions.kill("coordinator", "w1");

  await assert.rejects(add(harness, { name: "w1", brief: "again" }), /kill its helpers first/);

  await harness.actions.kill("coordinator", "h1");
  await add(harness, { name: "w1", brief: "again" });
});

test("a killed solo member does not shadow the group kill of the same base", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond(Array.from({ length: 3 }, () => fauxAssistantMessage("ok")));
  await add(harness, { name: "g", brief: "solo" });
  await idle(harness, "g");
  await harness.actions.kill("coordinator", "g");
  await add(harness, { name: "g", n: 2, brief: "group" });
  await idle(harness, "g-1");
  await idle(harness, "g-2");

  await harness.actions.kill("coordinator", "g");

  assert.equal(harness.roster.get("g-1")?.status, "killed");
  assert.equal(harness.roster.get("g-2")?.status, "killed");
  await assert.rejects(harness.actions.kill("coordinator", "g"), /already killed/);
});

test("a rejected spawn brief stays unread and the notice names it", async (t) => {
  const harness = await createSpawnHarness({
    createSession: async ({ options }) => {
      const result = await createAgentSession(options);
      result.session.prompt = async () => {
        throw new Error("rejected");
      };
      return result;
    },
  });
  t.after(harness.cleanup);

  const added = await add(harness, { name: "w1", brief: "work" });
  const briefSeq = added.members[0]?.briefSeq ?? 0;
  const posts = await waitFor(
    () => readBoardFile(harness.swarmDir),
    (all) => all.some((post) => post.text.includes(`undelivered: #${briefSeq}`)),
    "the failure notice",
  );

  assert.ok(posts.length >= 2);
  const status = harness.board.memberTable().members.find((entry) => entry.name === "w1");
  assert.ok((status?.readSeq ?? 0) < briefSeq);
});

test("a spawn records its managed workspace before the session starts", async (t) => {
  const hold = holdSessions();
  const harness = await createSpawnHarness({ beforeSession: hold.beforeSession });
  t.after(harness.cleanup);

  const outcome = add(harness, { name: "w1", brief: "work", workspace: "share" }).catch(
    (error: unknown) => error,
  );
  await waitFor(
    () => harness.sessionsInFlight,
    (open) => open === 1,
    "a held session",
  );
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.managed, true);

  // F14: shutdown fences the spawn, so nothing goes live or takes a turn behind it.
  const closing = harness.runtime.shutdown(2000);
  hold.open();
  await Promise.all([closing, outcome]);

  assert.equal(harness.runtime.isLive("w1"), false);
  assert.deepEqual(harness.prompts.get("w1") ?? [], []);
  assert.deepEqual(await worktrees(harness.repo), []);
});

test("a kill records its removal intent before removing the workspace", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("ok")]);
  await add(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  const cleanup = harness.workspace.cleanup.bind(harness.workspace);
  const seen: unknown[] = [];
  harness.workspace.cleanup = async (name, record) => {
    const document = JSON.parse(
      await readFile(path.join(harness.swarmDir, "roster.json"), "utf8"),
    ) as { members: { name: string; status: string; workspaceRecord: WorkspaceRecord }[] };
    const saved = document.members.find((entry) => entry.name === name);
    seen.push([saved?.status, saved?.workspaceRecord.cleanupPending]);
    return cleanup(name, record);
  };

  await harness.actions.kill("coordinator", "w1");

  assert.deepEqual(seen, [["killed", true]]);
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.cleanupPending, false);
});

test("shutdown fences an in-flight spawn, so it never goes live or takes a turn", async (t) => {
  const hold = holdSessions();
  const harness = await createSpawnHarness({ beforeSession: hold.beforeSession });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("must not run")]);

  const outcome = add(harness, { name: "w1", brief: "work" }).catch((error: unknown) => error);
  await waitFor(
    () => harness.sessionsInFlight,
    (open) => open === 1,
    "a held session",
  );
  const closing = harness.runtime.shutdown(2000);
  hold.open();
  await Promise.all([closing, outcome]);

  assert.equal(harness.runtime.isLive("w1"), false);
  assert.deepEqual(harness.prompts.get("w1") ?? [], []);
});

for (const mode of ["share", "branch"] as const) {
  test(`a crash right after a ${mode} workspace is created leaves a record to reclaim it`, async (t) => {
    const harness = await createSpawnHarness();
    t.after(harness.cleanup);
    let created = (_path: string): void => {};
    let resume = (): void => {};
    const creation = new Promise<string>((resolve) => {
      created = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const prepare = harness.workspace.prepareWithWarnings.bind(harness.workspace);
    harness.workspace.prepareWithWarnings = async (...args) => {
      const prepared = await prepare(...args);
      created(prepared.record.path);
      await resumed;
      return prepared;
    };
    const outcome = add(harness, { name: "w1", brief: "work", workspace: mode }).catch(
      (error: unknown) => error,
    );
    const workspacePath = await creation;

    // The process dies here: only what is on disk survives, and the open heals the row.
    try {
      await harness.roster.update("w1", { status: "stopped" });
      await harness.runtime.retryPendingCleanup();

      assert.equal(await exists(workspacePath), false);
      assert.deepEqual(await worktrees(harness.repo), []);
      assert.equal(harness.roster.get("w1"), undefined);
    } finally {
      resume();
      await outcome;
    }
  });
}

test("a re-added name never loses its workspace to the spawn it replaced", async (t) => {
  const hold = holdSessions();
  const harness = await createSpawnHarness({
    beforeSession: async (name) => {
      if (name === "g-1") await hold.beforeSession(name);
    },
  });
  t.after(harness.cleanup);
  harness.respond(Array.from({ length: 3 }, () => fauxAssistantMessage("ok")));
  const batch = add(harness, { name: "g", n: 2, brief: "work", workspace: "share" }).catch(
    (error: unknown) => error,
  );
  const readd = () => add(harness, { name: "g-2", brief: "again", workspace: "share" });
  try {
    await waitFor(
      () => harness.runtime.isLive("g-2"),
      (live) => live,
      "g-2 waiting for its brief turn",
    );
    await harness.actions.kill("coordinator", "g-2");
    // Refused or accepted, a replacement must keep its own workspace.
    await readd().catch(() => undefined);
  } finally {
    hold.open();
    await batch;
  }

  if (harness.roster.get("g-2")?.status !== "active") await readd();
  const workspace = harness.roster.get("g-2")?.workspaceRecord?.path ?? "";
  assert.equal(harness.roster.get("g-2")?.status, "active");
  assert.equal(await exists(workspace), true, "the live g-2 lost its worktree");
  assert.ok((await worktrees(harness.repo)).some((entry) => entry.endsWith("g-2")));
});

for (const [mode, container] of [
  ["share", "worktrees"],
  ["branch", "clones"],
] as const) {
  test(`a ${mode} spawn into a leftover empty directory still records its workspace`, async (t) => {
    const harness = await createSpawnHarness();
    t.after(harness.cleanup);
    const leftover = path.join(harness.swarmDir, container, "w1");
    await mkdir(leftover, { recursive: true });
    harness.respond([fauxAssistantMessage("ok")]);

    await add(harness, { name: "w1", brief: "work", workspace: mode });

    assert.equal(harness.roster.get("w1")?.workspaceRecord?.managed, true);
    await harness.actions.kill("coordinator", "w1");
    assert.equal(await exists(leftover), false);
    assert.deepEqual(await worktrees(harness.repo), []);
  });
}
