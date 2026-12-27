import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { TranscriptFileReader } from "../../src/ui/transcript-source.ts";
import {
  addWorker,
  awaitRow,
  createSpawnHarness,
  idle,
  readBoardFile,
  row,
  type SpawnHarness,
  waitFor,
} from "./spawn-fixture.ts";

const FAKE_ACP = fileURLToPath(new URL("./fake-acp-server.ts", import.meta.url));

interface AcpLogMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface AcpLogEntry {
  kind: string;
  pid?: number;
  argv?: string[];
  cwd?: string;
  cwdExists?: boolean;
  message?: AcpLogMessage;
}

interface AgyEnv {
  dir: string;
  scenarioPath: string;
  logPath: string;
  command: readonly string[];
  writeScenario(scenario: unknown): Promise<void>;
  log(): Promise<AcpLogEntry[]>;
}

const createAgyEnv = async (scenario: unknown): Promise<AgyEnv> => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-agy-"));
  const scenarioPath = path.join(dir, "scenario.json");
  const logPath = path.join(dir, "acp.log");
  await writeFile(scenarioPath, JSON.stringify(scenario));
  return {
    dir,
    scenarioPath,
    logPath,
    command: [process.execPath, FAKE_ACP, "--scenario", scenarioPath, "--log", logPath],
    writeScenario: async (next) => {
      await writeFile(scenarioPath, JSON.stringify(next));
    },
    log: async () => {
      try {
        const text = await readFile(logPath, "utf8");
        return text
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as AcpLogEntry);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
};

const withAgyHarness = async (
  t: TestContext,
  scenario: unknown,
  options: {
    acpCommand?: readonly string[];
    maxLiveWorkers?: number;
    workerThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  } = {},
): Promise<{ env: AgyEnv; harness: SpawnHarness }> => {
  const env = await createAgyEnv(scenario);
  const harness = await createSpawnHarness({
    acpCommand: options.acpCommand ?? env.command,
    ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
    ...(options.workerThinkingLevel === undefined
      ? {}
      : { workerThinkingLevel: options.workerThinkingLevel }),
  });
  t.after(async () => {
    await harness.cleanup();
    await rm(env.dir, { recursive: true, force: true });
  });
  return { env, harness };
};

const chunk = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});

const toolCall = (toolCallId: string, name = "run_command") => ({
  sessionUpdate: "tool_call",
  toolCallId,
  name,
  rawInput: {},
});

const toolDone = (toolCallId: string, text = "ok") => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  status: "completed",
  content: [{ type: "text", text }],
});

const messagesOf = (entries: readonly AcpLogEntry[], pid?: number): AcpLogMessage[] =>
  entries
    .filter((entry) => entry.kind === "message" && (pid === undefined || entry.pid === pid))
    .map((entry) => entry.message)
    .filter((message): message is AcpLogMessage => message !== undefined);

const requestsFor = (messages: readonly AcpLogMessage[], method: string): AcpLogMessage[] =>
  messages.filter((message) => message.method === method);

const startsOf = (entries: readonly AcpLogEntry[]): AcpLogEntry[] =>
  entries.filter((entry) => entry.kind === "start");

const promptTexts = (messages: readonly AcpLogMessage[]): string[] =>
  requestsFor(messages, "session/prompt").map((message) => {
    const prompt = (message.params as { prompt?: { text?: string }[] } | undefined)?.prompt;
    return prompt?.[0]?.text ?? "";
  });

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const waitForDead = async (pid: number): Promise<void> => {
  const deadline = performance.now() + 3000;
  while (pidAlive(pid)) {
    if (performance.now() > deadline) throw new Error(`process ${pid} is still alive`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const postFrom = async (
  harness: SpawnHarness,
  member: string,
  accept: (post: { text: string; mentions: string[] }) => boolean,
  label: string,
) =>
  waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.some((post) => post.member === member && accept(post)),
    label,
  );

const waitPostCount = (
  harness: SpawnHarness,
  member: string,
  count: number,
  label: string,
): Promise<void> =>
  waitFor(
    () => readBoardFile(harness.swarmDir),
    (posts) => posts.filter((post) => post.member === member).length >= count,
    label,
  ).then(() => undefined);

const settledPi = async (
  harness: SpawnHarness,
  name: string,
  response = fauxAssistantMessage("ready"),
): Promise<void> => {
  harness.respond([response]);
  await addWorker(harness, { name, brief: "stand by" });
  await idle(harness, name);
  await awaitRow(harness, name, (member) => member.state === "waiting");
};

const contentText = (message: unknown): string => {
  const content =
    typeof message === "object" && message !== null
      ? (message as { content?: unknown }).content
      : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text"
        ? String((block as { text?: unknown }).text ?? "")
        : "",
    )
    .join("");
};

test("an agy worker starts on the ACP session and add returns before its turn ends", {
  timeout: 10_000,
}, async (t) => {
  const release = path.join(tmpdir(), `pi-swarm-release-${process.pid}-${Date.now()}`);
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    levels: ["medium"],
    turns: [{ holdUntilFile: release }],
  });

  const added = await addWorker(harness, {
    name: "w1",
    brief: "do it",
    model: "agy#m1:medium",
    workspace: "share",
  });
  assert.equal(added.members[0]?.name, "w1");
  assert.equal(existsSync(release), false, "the turn was still unanswered when add returned");
  assert.equal(harness.sessionCreations.length, 0, "no Pi session was created");
  assert.equal(harness.roster.get("w1")?.model, "agy#m1:medium");
  const worktree = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(typeof worktree === "string");
  assert.equal(worktree, path.join(harness.swarmDir, "worktrees", "w1"));
  const expectedCwd = await realpath(worktree);

  const entries = await waitFor(
    () => env.log(),
    (value) => startsOf(value).length === 1 && promptTexts(messagesOf(value)).length === 1,
    "the ACP server start and prompt",
  );
  const start = startsOf(entries)[0];
  assert.equal(start?.cwd, expectedCwd);
  assert.ok(promptTexts(messagesOf(entries))[0]?.includes("do it"));

  await writeFile(release, "go");
  await postFrom(harness, "w1", (post) => post.text.includes("ended its turn"), "w1 notice");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await rm(release, { force: true });
});

test("a bare model id is refused and models listings omit agy references", async (t) => {
  const { env, harness } = await withAgyHarness(t, {});

  await assert.rejects(
    addWorker(harness, { name: "bad", brief: "do it", model: "m1" }),
    /unknown model "m1"/,
  );
  assert.equal(startsOf(await env.log()).length, 0, "the bare id started no ACP process");

  await addWorker(harness, { name: "w1", brief: "do it", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text.includes("ended its turn"), "w1 notice");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const expected = [...harness.models].sort();
  const scoped = await harness.actions.models("coordinator");
  const all = await harness.actions.models("coordinator", { all: true });
  assert.deepEqual(scoped.models, expected);
  assert.deepEqual(all.models, expected);
  assert.equal(
    scoped.models.some((model) => model.includes("agy")),
    false,
  );
  assert.equal(
    all.models.some((model) => model.includes("agy")),
    false,
  );
});

test("adding an agy worker with a missing command fails and leaves the swarm usable", async (t) => {
  const missing = path.join(
    tmpdir(),
    `pi-swarm-missing-agy-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  assert.equal(existsSync(missing), false);
  const harness = await createSpawnHarness({ acpCommand: [missing] });
  t.after(harness.cleanup);

  await assert.rejects(
    addWorker(harness, { name: "w1", brief: "do it", model: "agy#m1" }),
    (error: unknown) => error instanceof Error && error.message.includes(missing),
  );
  assert.equal(harness.roster.get("w1"), undefined);
  const names = (await harness.actions.status("coordinator")).members.map((member) => member.name);
  assert.equal(names.includes("w1"), false);

  harness.respond([fauxAssistantMessage("pi worker ok")]);
  await addWorker(harness, { name: "w2", brief: "run it" });
  await idle(harness, "w2");
  await awaitRow(harness, "w2", (member) => member.state === "waiting");
  assert.equal((harness.prompts.get("w2") ?? []).length >= 1, true);
});

test("an agy worker's reply posts unchanged and wakes only its spawner", async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [
      {
        updates: [
          chunk("Checking"),
          toolCall("c1"),
          toolDone("c1", "ok"),
          chunk("[done] ask @p2 or @all"),
        ],
      },
    ],
  });

  await settledPi(harness, "p1");
  await settledPi(harness, "p2");
  harness.respond([fauxAssistantMessage("noted")]);
  await harness.actions.add("p1", {
    name: "w1",
    brief: "do it",
    model: "agy#m1",
    workspace: "inherit",
  });

  await postFrom(
    harness,
    "w1",
    (post) => post.text === "[done] ask @p2 or @all",
    "the w1 reply post",
  );
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await waitFor(
    () => harness.prompts.get("p1") ?? [],
    (prompts) => prompts.some((entry) => entry.text.includes("[done] ask @p2 or @all")),
    "the spawner's wake turn",
  );
  await idle(harness, "p1");

  const posts = (await readBoardFile(harness.swarmDir)).filter((post) => post.member === "w1");
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.text, "[done] ask @p2 or @all");
  assert.deepEqual(posts[0]?.mentions, ["p1"]);
  assert.equal((harness.prompts.get("p2") ?? []).length, 1);
  assert.equal((harness.prompts.get("coordinator") ?? []).length, 0);
});

test("an agy worker's reply goes to the coordinator once its spawner is killed", {
  timeout: 10_000,
}, async (t) => {
  const release = path.join(tmpdir(), `pi-swarm-release-${process.pid}-${Date.now()}`);
  const { harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("result")], holdUntilFile: release }],
  });

  await settledPi(harness, "p1");
  await harness.actions.add("p1", {
    name: "w1",
    brief: "do it",
    model: "agy#m1",
    workspace: "inherit",
  });
  await harness.actions.kill("coordinator", "p1");
  await writeFile(release, "go");

  const posts = await postFrom(harness, "w1", (post) => post.text === "result", "w1 reply");
  const post = posts.find((entry) => entry.member === "w1");
  assert.equal(post?.text, "result");
  assert.deepEqual(post?.mentions, ["coordinator"]);
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await rm(release, { force: true });
});

test("an agy worker notifies its spawner on empty turns and reports a failed turn once", {
  timeout: 10_000,
}, async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [
      { updates: [toolCall("c1"), toolDone("c1")] },
      { updates: [toolCall("c2"), toolDone("c2")] },
      { promptError: "quota" },
    ],
  });

  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await postFrom(
    harness,
    "w1",
    (post) => post.text.includes("ended its turn without a reply"),
    "first empty-turn notice",
  );
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.runtime.post("coordinator", "@w1 two");
  await waitPostCount(harness, "w1", 2, "second empty-turn notice");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.runtime.post("coordinator", "@w1 three");
  await postFrom(harness, "w1", (post) => post.text.includes("quota"), "failed-turn report");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const posts = (await readBoardFile(harness.swarmDir)).filter((post) => post.member === "w1");
  assert.equal(posts.length, 3);
  for (const post of posts) assert.deepEqual(post.mentions, ["coordinator"]);
  assert.equal(
    posts.filter((post) => post.text.includes("ended its turn without a reply")).length,
    2,
  );
  assert.equal(posts.filter((post) => post.text.includes("quota")).length, 1);
});

test("an agy worker continues its conversation while live and after hibernation", {
  timeout: 10_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    sessionId: "s-1",
    turns: [
      { updates: [chunk("[done] ok")] },
      { updates: [chunk("[done] ok")] },
      { updates: [chunk("[done] ok")] },
    ],
  });

  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "[done] ok", "first reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.runtime.post("coordinator", "@w1 two");
  await waitPostCount(harness, "w1", 2, "second reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  let entries = await env.log();
  const firstStart = startsOf(entries)[0];
  assert.ok(firstStart?.pid !== undefined);
  assert.equal(startsOf(entries).length, 1);
  assert.equal(
    promptTexts(messagesOf(entries, firstStart.pid)).some((text) => text.includes("two")),
    true,
  );

  assert.equal(await harness.runtime.reclaimSlots(1), 1);
  assert.equal((await row(harness, "w1")).state, "stopped");
  await waitForDead(firstStart.pid);

  await harness.runtime.post("coordinator", "@w1 three");
  await waitPostCount(harness, "w1", 3, "third reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  entries = await env.log();
  const starts = startsOf(entries);
  assert.equal(starts.length, 2);
  const secondPid = starts[1]?.pid;
  assert.ok(secondPid !== undefined && secondPid !== firstStart.pid);
  const secondMessages = messagesOf(entries, secondPid);
  const resume = requestsFor(secondMessages, "session/resume")[0];
  assert.equal((resume?.params as { sessionId?: unknown } | undefined)?.sessionId, "s-1");
  assert.equal(requestsFor(secondMessages, "session/new").length, 0);
  assert.equal(
    promptTexts(secondMessages).some((text) => text.includes("three")),
    true,
  );
  assert.equal(requestsFor(messagesOf(entries), "session/new").length, 1);
});

test("a refused agy revival leaves the worker stopped and a later mention retries", {
  timeout: 10_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    sessionId: "s-1",
    resumeErrors: ["gone"],
    turns: [{ updates: [chunk("[done] ok")] }, { updates: [chunk("[done] again")] }],
  });

  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "[done] ok", "first reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(await harness.runtime.reclaimSlots(1), 1);
  assert.equal((await row(harness, "w1")).state, "stopped");

  await harness.runtime.post("coordinator", "@w1 two");
  const firstFailed = await postFrom(
    harness,
    "w1",
    (post) => post.text.includes("gone"),
    "failed revival notice",
  );
  const gonePost = firstFailed.find((post) => post.member === "w1" && post.text.includes("gone"));
  assert.ok(gonePost !== undefined);
  assert.equal(gonePost.mentions.includes("coordinator"), true);
  assert.equal((await row(harness, "w1")).state, "stopped");

  await harness.runtime.post("coordinator", "@w1 three");
  await postFrom(harness, "w1", (post) => post.text === "[done] again", "resumed reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const entries = await env.log();
  const allMessages = messagesOf(entries);
  assert.equal(requestsFor(allMessages, "session/new").length, 1);
  const resumes = requestsFor(allMessages, "session/resume");
  assert.equal(resumes.length >= 2, true);
  for (const resume of resumes) {
    assert.equal((resume.params as { sessionId?: unknown } | undefined)?.sessionId, "s-1");
  }
  const starts = startsOf(entries);
  const finalPid = starts.at(-1)?.pid;
  assert.ok(finalPid !== undefined);
  assert.equal(
    promptTexts(messagesOf(entries, finalPid)).some((text) => text.includes("three")),
    true,
  );
});

test("switching an agy worker's model keeps its process and stores the new reference", {
  timeout: 10_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1", "m2"],
    levels: ["low", "medium", "high"],
    turns: [{ updates: [chunk("[done] ok")] }, { updates: [chunk("[done] updated")] }],
  });

  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "[done] ok", "first reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const switched = await harness.actions.model("coordinator", {
    name: "w1",
    model: "agy#m2:low",
  });
  assert.deepEqual(switched, {
    name: "w1",
    model: "agy#m2:low",
    state: "working",
    switched: "waiting",
  });
  await postFrom(harness, "w1", (post) => post.text === "[done] updated", "switched reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  assert.equal(harness.roster.get("w1")?.model, "agy#m2:low");

  const entries = await env.log();
  const starts = startsOf(entries);
  assert.equal(starts.length, 1);
  const pid = starts[0]?.pid;
  assert.ok(pid !== undefined);
  const messages = messagesOf(entries, pid);
  const setModel = messages.findIndex(
    (message) =>
      message.method === "session/set_model" &&
      (message.params as { modelId?: unknown } | undefined)?.modelId === "m2",
  );
  const setLevel = messages.findIndex(
    (message) =>
      message.method === "session/set_config_option" &&
      (message.params as { value?: unknown } | undefined)?.value === "low",
  );
  const prompts = messages
    .map((message, index) => ({ message, index }))
    .filter((entry) => entry.message.method === "session/prompt")
    .map((entry) => entry.index);
  assert.equal(setModel >= 0, true);
  assert.equal(setLevel > setModel, true);
  assert.equal(
    prompts.some((index) => index > setLevel),
    true,
  );
});

test("killing an agy worker waits for its process to exit before removing the worktree", {
  timeout: 10_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    exitOnStdinCloseMs: 300,
    recordCloseCwd: true,
    turns: [{ holdUntilCancel: true }],
  });

  await addWorker(harness, {
    name: "w1",
    brief: "work",
    model: "agy#m1",
    workspace: "share",
  });
  const worktree = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(typeof worktree === "string");
  const expectedCwd = await realpath(worktree);
  const entries = await waitFor(
    () => env.log(),
    (value) => {
      const starts = startsOf(value);
      if (starts.length !== 1) return false;
      const pid = starts[0]?.pid;
      return (
        starts[0]?.cwd === expectedCwd &&
        requestsFor(messagesOf(value, pid), "session/prompt").length === 1
      );
    },
    "the running ACP turn",
  );
  const pid = startsOf(entries)[0]?.pid;
  assert.ok(pid !== undefined);
  assert.equal(existsSync(worktree), true);

  await harness.actions.kill("coordinator", "w1");

  assert.equal(pidAlive(pid), false);
  assert.equal(existsSync(worktree), false);
  const after = await env.log();
  const closed = after.find((entry) => entry.kind === "close" && entry.pid === pid);
  assert.equal(closed?.cwdExists, true);
});

test("shutdown kills a stubborn agy server within its deadline and stores workers stopped", {
  timeout: 10_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("[done] one")] }],
  });

  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "[done] one", "first worker reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await env.writeScenario({
    ignoreStdinClose: true,
    turns: [{}, { updates: [chunk("[done] two")] }],
  });
  await addWorker(harness, { name: "w2", brief: "two", model: "agy#m1" });
  await postFrom(harness, "w2", (post) => post.text === "[done] two", "second worker reply");
  await awaitRow(harness, "w2", (member) => member.state === "waiting");

  const pids = startsOf(await env.log()).map((entry) => entry.pid);
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.ok(typeof pid === "number");

  const startedAt = performance.now();
  await harness.runtime.shutdown(1000);
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed < 2000, `shutdown took ${elapsed} ms`);
  for (const pid of pids) {
    assert.ok(typeof pid === "number" && pidAlive(pid) === false);
  }

  const persisted = JSON.parse(
    await readFile(path.join(harness.swarmDir, "roster.json"), "utf8"),
  ) as { members: { name: string; status: string }[] };
  assert.equal(persisted.members.find((member) => member.name === "w1")?.status, "stopped");
  assert.equal(persisted.members.find((member) => member.name === "w2")?.status, "stopped");
});

test("unsupported agy uses fail without changing the swarm", { timeout: 15_000 }, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("ready")] }, { updates: [chunk("[done] w2 done")] }],
  });

  await settledPi(harness, "p1");
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] p2 done" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "p2", brief: "stand by" });
  await idle(harness, "p2");
  await postFrom(harness, "p2", (post) => post.text.includes("[done] p2 done"), "p2 done post");
  await awaitRow(harness, "p2", (member) => member.state === "waiting");

  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "ready", "w1 reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await addWorker(harness, { name: "w2", brief: "two", model: "agy#m1" });
  await postFrom(harness, "w2", (post) => post.text === "[done] w2 done", "w2 reply");
  await awaitRow(harness, "w2", (member) => member.state === "waiting");

  assert.equal(await harness.runtime.reclaimSlots(2), 2);
  assert.equal(harness.roster.get("p2")?.state, "stopped");
  assert.equal(harness.roster.get("w2")?.state, "stopped");
  assert.equal(harness.roster.get("p1")?.status, "active");
  assert.equal(harness.roster.get("w1")?.status, "active");

  const snapshot = () =>
    harness.roster
      .members()
      .map((member) => ({ name: member.name, model: member.model, status: member.status }))
      .sort((left, right) => left.name.localeCompare(right.name));
  const before = snapshot();
  const startsBefore = startsOf(await env.log()).length;

  const attempts: [string, () => Promise<unknown>][] = [
    [
      "add agy model with fork",
      () =>
        harness.actions.add("coordinator", {
          name: "f1",
          brief: "x",
          model: "agy#m1",
          workspace: "inherit",
          fork: "p1",
        }),
    ],
    [
      "add Pi model forked from agy member",
      () =>
        harness.actions.add("coordinator", {
          name: "f2",
          brief: "x",
          model: "faux/faux-1",
          workspace: "inherit",
          fork: "w1",
        }),
    ],
    [
      "switch live Pi worker to agy",
      () => harness.actions.model("coordinator", { name: "p1", model: "agy#m1" }),
    ],
    [
      "switch stopped Pi worker to agy",
      () => harness.actions.model("coordinator", { name: "p2", model: "agy#m1" }),
    ],
    [
      "switch live agy worker to Pi",
      () => harness.actions.model("coordinator", { name: "w1", model: "faux/faux-1" }),
    ],
    [
      "switch stopped agy worker to Pi",
      () => harness.actions.model("coordinator", { name: "w2", model: "faux/faux-1" }),
    ],
    ["switch coordinator to agy", () => harness.actions.model("coordinator", { model: "agy#m1" })],
    [
      "add monitor on agy",
      () =>
        harness.actions.add("coordinator", {
          name: "monitor",
          brief: "x",
          model: "agy#m1",
          workspace: "inherit",
        }),
    ],
    [
      "add monitor group on agy",
      () =>
        harness.actions.add("coordinator", {
          name: "monitor",
          brief: "x",
          model: "agy#m1",
          workspace: "inherit",
          n: 2,
        }),
    ],
  ];

  for (const [label, attempt] of attempts) {
    let message: string | undefined;
    try {
      await attempt();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert.ok(message !== undefined, `${label} should reject`);
    assert.equal(message.includes("agy"), true, `${label}: ${message}`);
  }

  assert.deepEqual(snapshot(), before);
  assert.equal(startsOf(await env.log()).length, startsBefore);
  const names = harness.roster.members().map((member) => member.name);
  assert.equal(names.includes("monitor"), false);
  assert.equal(names.includes("monitor-1"), false);
  assert.equal(names.includes("f1"), false);
  assert.equal(names.includes("f2"), false);
});

test("an agy turn records its tokens at zero cost once", { timeout: 10_000 }, async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [
      {
        updates: [chunk("Look"), toolCall("c1"), toolDone("c1", "ok"), chunk("All good")],
        response: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            cachedReadTokens: 40,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: 160,
          },
        },
      },
    ],
  });

  await addWorker(harness, { name: "w1", brief: "go", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "All good", "w1 reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const records = harness.usage.filter((record) => record.note === "w1");
  assert.equal(records.length, 1);
  const record = records[0];
  assert.ok(record !== undefined);
  assert.equal(record.kind, "subagent");
  assert.equal(record.provider, "agy");
  assert.equal(record.model, "m1");
  assert.equal(record.usage.input, 100);
  assert.equal(record.usage.output, 20);
  assert.equal(record.usage.cacheRead, 40);
  assert.equal(record.usage.cacheWrite, 0);
  assert.equal(record.usage.reasoning, 0);
  assert.equal(record.usage.totalTokens, 160);
  assert.deepEqual(record.usage.cost, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  });
});

test("an agy worker's saved transcript stays readable after hibernation and kill", {
  timeout: 10_000,
}, async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("[done] ok")] }],
  });

  await addWorker(harness, { name: "w1", brief: "do it", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "[done] ok", "w1 reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  assert.equal(await harness.runtime.reclaimSlots(1), 1);
  await awaitRow(harness, "w1", (member) => member.state === "stopped");
  const file = harness.runtime.sessionFile("w1");
  assert.ok(typeof file === "string");
  const check = async (): Promise<void> => {
    const transcript = await new TranscriptFileReader().read(harness.runtime.sessionFile("w1"));
    assert.equal(transcript.kind, "messages");
    if (transcript.kind !== "messages") return;
    const user = transcript.messages.find((message) => message.role === "user");
    const assistant = transcript.messages.find((message) => message.role === "assistant");
    assert.ok(user !== undefined);
    assert.ok(assistant !== undefined);
    assert.equal(contentText(user).includes("do it"), true);
    assert.equal(contentText(assistant), "[done] ok");
  };
  await check();

  await harness.actions.kill("coordinator", "w1");
  assert.equal(harness.roster.get("w1")?.status, "killed");
  await check();
});

test("a crashed agy worker reports the crash and refused resume, then recovers on mention", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    sessionId: "s-1",
    resumeErrors: ["gone"],
    turns: [
      {
        updates: [chunk("partial")],
        crashAfterChunk: { after: 1, code: 3, stderr: "boom" },
      },
      { updates: [chunk("[done] three")] },
    ],
  });

  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text.includes("exit code 3"), "crash report");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.runtime.post("coordinator", "@w1 two");
  await postFrom(harness, "w1", (post) => post.text.includes("gone"), "refused resume report");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.runtime.post("coordinator", "@w1 three");
  await postFrom(harness, "w1", (post) => post.text === "[done] three", "recovery reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const posts = (await readBoardFile(harness.swarmDir)).filter(
    (post) => post.member === "w1" && post.mentions.includes("coordinator"),
  );
  assert.equal(posts.filter((post) => post.text.includes("exit code 3")).length, 1);
  assert.equal(posts.filter((post) => post.text.includes("gone")).length, 1);

  const entries = await env.log();
  const allMessages = messagesOf(entries);
  assert.equal(requestsFor(allMessages, "session/new").length, 1);
  const starts = startsOf(entries);
  const lastPid = starts.at(-1)?.pid;
  assert.ok(lastPid !== undefined);
  const lastMessages = messagesOf(entries, lastPid);
  const resume = requestsFor(lastMessages, "session/resume")[0];
  assert.equal((resume?.params as { sessionId?: unknown } | undefined)?.sessionId, "s-1");
  assert.equal(requestsFor(lastMessages, "session/new").length, 0);
  assert.equal(
    promptTexts(lastMessages).some((text) => text.includes("three")),
    true,
  );
});

const holdBoardPost = (
  harness: SpawnHarness,
  match: (input: Parameters<SpawnHarness["board"]["postMessage"]>[0]) => boolean,
): { held: Promise<void>; release: () => void } => {
  const original = harness.board.postMessage.bind(harness.board);
  let heldResolve!: () => void;
  const held = new Promise<void>((resolve) => {
    heldResolve = resolve;
  });
  let releaseResolve!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let matched = false;
  harness.board.postMessage = async (input) => {
    if (!matched && match(input)) {
      matched = true;
      heldResolve();
      await gate;
    }
    return original(input);
  };
  return { held, release: () => releaseResolve() };
};

test("a delayed ACP reply post does not clobber the next turn's done flag", {
  timeout: 10_000,
}, async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("[done] one")] }, { updates: [chunk("working")] }],
  });
  const gate = holdBoardPost(
    harness,
    (input) => input.member === "w1" && input.text === "[done] one",
  );
  t.after(gate.release);
  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await gate.held;

  await harness.runtime.post("coordinator", "@w1 two");
  await postFrom(harness, "w1", (post) => post.text === "working", "the second turn reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  gate.release();
  await postFrom(harness, "w1", (post) => post.text === "[done] one", "the delayed first reply");
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(await harness.runtime.reclaimSlots(1), 0);
  assert.equal((await row(harness, "w1")).state, "waiting");
});

test("a delayed agy reply post does not park while the next turn is failing", {
  timeout: 15_000,
}, async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("[done] one")] }, { promptError: "boom" }],
  });
  const replyGate = holdBoardPost(
    harness,
    (input) => input.member === "w1" && input.text === "[done] one",
  );
  const failureGate = holdBoardPost(
    harness,
    (input) => input.member === "w1" && input.text.includes("failed and is waiting"),
  );
  t.after(replyGate.release);
  t.after(failureGate.release);
  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await replyGate.held;

  await harness.runtime.post("coordinator", "@w1 two");
  await failureGate.held;
  assert.equal(harness.board.isParked("w1"), false);
  replyGate.release();
  await postFrom(harness, "w1", (post) => post.text === "[done] one", "the delayed first reply");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(harness.board.isParked("w1"), false);

  failureGate.release();
  await postFrom(
    harness,
    "w1",
    (post) => post.text.includes("failed and is waiting"),
    "the failure report",
  );
});

test("killing an agy worker while its reply post is pending writes no handler error", {
  timeout: 10_000,
}, async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("result")] }],
  });
  const gate = holdBoardPost(harness, (input) => input.member === "w1" && input.text === "result");
  t.after(gate.release);
  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await gate.held;

  await harness.actions.kill("coordinator", "w1");
  gate.release();
  await harness.runtime.dispose();

  const posts = (await readBoardFile(harness.swarmDir)).filter((post) => post.member === "w1");
  assert.equal(
    posts.some((post) => post.text.includes("left a session event")),
    false,
  );
});

test("shutting down while an agy reply post is pending writes no handler error", {
  timeout: 10_000,
}, async (t) => {
  const { harness } = await withAgyHarness(t, {
    turns: [{ updates: [chunk("result")] }],
  });
  const gate = holdBoardPost(harness, (input) => input.member === "w1" && input.text === "result");
  t.after(gate.release);
  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1" });
  await gate.held;

  const shutdown = harness.runtime.shutdown(1000);
  gate.release();
  await shutdown;

  const posts = (await readBoardFile(harness.swarmDir)).filter((post) => post.member === "w1");
  assert.equal(
    posts.some((post) => post.text.includes("left a session event")),
    false,
  );
});

test("an unbriefed agy worker with a missing session file revives with a fresh session", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    sessionId: "s-1",
    turns: [
      { updates: [chunk("[done] ok")] },
      { updates: [chunk("[done] fresh")] },
      { updates: [chunk("[done] again")] },
    ],
  });
  await addWorker(harness, { name: "w1", brief: "SECRET-BRIEF", model: "agy#m1" });
  await postFrom(harness, "w1", (post) => post.text === "[done] ok", "the first reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const sessionFile = harness.roster.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");

  await harness.runtime.dispose();
  await harness.roster.update("w1", { status: "stopped", unbriefedSeq: 1 });
  await rm(sessionFile);

  await harness.runtime.post("coordinator", "@w1 again");
  await postFrom(
    harness,
    "w1",
    (post) => post.text === "[done] fresh",
    "the fresh-session brief reply",
  );
  await postFrom(harness, "w1", (post) => post.text === "[done] again", "the revived wake reply");

  const entries = await env.log();
  const starts = startsOf(entries);
  assert.equal(starts.length, 2);
  const secondPid = starts[1]?.pid;
  assert.ok(secondPid !== undefined);
  const secondMessages = messagesOf(entries, secondPid);
  assert.equal(requestsFor(secondMessages, "session/new").length, 1);
  assert.equal(requestsFor(secondMessages, "session/resume").length, 0);
  assert.equal(
    promptTexts(secondMessages).some((text) => text.includes("SECRET-BRIEF")),
    true,
  );
});

test("a failed same-model agy switch restores the previous thinking level", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    levels: ["low", "medium"],
    turns: [{ updates: [chunk("[done] one")] }, { updates: [chunk("[done] two")] }],
  });
  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1:medium" });
  await postFrom(harness, "w1", (post) => post.text === "[done] one", "the first reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await assert.rejects(
    harness.actions.model("coordinator", { name: "w1", model: "agy#m1:xhigh" }),
    /not offered/i,
  );
  assert.equal((await row(harness, "w1")).model, "agy#m1:medium");
  await harness.runtime.post("coordinator", "@w1 two");
  await postFrom(harness, "w1", (post) => post.text === "[done] two", "the next reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const entries = await env.log();
  const starts = startsOf(entries);
  assert.equal(starts.length, 1);
  const pid = starts[0]?.pid;
  assert.ok(pid !== undefined);
  const messages = messagesOf(entries, pid);
  assert.deepEqual(
    requestsFor(messages, "session/set_config_option").map(
      (message) => (message.params as { value?: unknown } | undefined)?.value,
    ),
    ["medium", "xhigh", "medium"],
  );
});

test("switching a live agy model without a suffix clears its stale level and applies the default", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(
    t,
    {
      models: ["m1", "m2"],
      levels: ["low", "medium", "high"],
      turns: [
        { updates: [chunk("[done] one")] },
        { updates: [chunk("[done] continued")] },
        { updates: [chunk("[done] two")] },
      ],
    },
    { workerThinkingLevel: "high" },
  );
  await addWorker(harness, { name: "w1", brief: "one", model: "agy#m1:medium" });
  await postFrom(harness, "w1", (post) => post.text === "[done] one", "the first reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const switched = await harness.actions.model("coordinator", { name: "w1", model: "agy#m2" });
  assert.equal(switched.model, "agy#m2");
  await postFrom(harness, "w1", (post) => post.text === "[done] continued", "the switched reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const firstEntries = await env.log();
  const firstStarts = startsOf(firstEntries);
  assert.equal(firstStarts.length, 1);
  const firstPid = firstStarts[0]?.pid;
  assert.ok(firstPid !== undefined);
  const firstMessages = messagesOf(firstEntries, firstPid);
  assert.deepEqual(
    requestsFor(firstMessages, "session/set_config_option").map(
      (message) => (message.params as { value?: unknown } | undefined)?.value,
    ),
    ["medium", "high"],
  );

  assert.equal(await harness.runtime.reclaimSlots(1), 1);
  assert.equal((await row(harness, "w1")).state, "stopped");
  await harness.runtime.post("coordinator", "@w1 two");
  await postFrom(harness, "w1", (post) => post.text === "[done] two", "the revived reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const entries = await env.log();
  const starts = startsOf(entries);
  assert.equal(starts.length, 2);
  const secondPid = starts[1]?.pid;
  assert.ok(secondPid !== undefined);
  const secondMessages = messagesOf(entries, secondPid);
  assert.equal(requestsFor(secondMessages, "session/resume").length, 1);
  assert.equal(requestsFor(secondMessages, "session/new").length, 0);
  assert.deepEqual(
    requestsFor(secondMessages, "session/set_config_option").map(
      (message) => (message.params as { value?: unknown } | undefined)?.value,
    ),
    ["high"],
  );
});
