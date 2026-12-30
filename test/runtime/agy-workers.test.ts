import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { SwarmSession } from "../../src/extension/session.ts";
import { type AcpAgentRegistry, DEFAULT_ACP_AGENTS } from "../../src/runtime/acp-registry.ts";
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

const ACP_PROMPT_START =
  "You are a pi-swarm worker running through the Agent Client Protocol (ACP).";

interface SessionHarness {
  session: SwarmSession;
  usage: UsageRecord[];
  coordinatorSwitches: string[];
  coordinatorCwd: string;
  reopen(acpAgents: AcpAgentRegistry): Promise<SwarmSession>;
}

const createSessionHarness = async (
  t: TestContext,
  options: {
    acpAgents: AcpAgentRegistry;
    workerThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    coordinatorSessionFile?: () => string | undefined;
  },
): Promise<SessionHarness> => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-session-"));
  const agentDir = path.join(base, "agent");
  const coordinatorCwd = path.join(base, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(coordinatorCwd, { recursive: true });
  const usage: UsageRecord[] = [];
  const coordinatorSwitches: string[] = [];
  const piModels = [
    { provider: "faux", id: "faux-1" },
    { provider: "faux", id: "faux-2" },
  ];
  const open = (acpAgents: AcpAgentRegistry): Promise<SwarmSession> =>
    SwarmSession.open({
      agentDir,
      cwd: coordinatorCwd,
      sessionId: "s1",
      ...(options.coordinatorSessionFile === undefined
        ? {}
        : { coordinatorSessionFile: options.coordinatorSessionFile }),
      availableModels: () => piModels,
      allModels: () => piModels,
      scopedModels: () => [],
      coordinatorModel: "faux/faux-1",
      setCoordinatorModel: async (ref) => {
        coordinatorSwitches.push(ref);
        return true;
      },
      ...(options.workerThinkingLevel === undefined
        ? {}
        : { workerThinkingLevel: options.workerThinkingLevel }),
      shutdownTimeoutMs: 2000,
      recordUsage: (record) => {
        usage.push(record);
      },
      notify: () => undefined,
      wakeCoordinator: () => undefined,
      acpAgents,
    });
  const sessions: SwarmSession[] = [];
  const track = async (acpAgents: AcpAgentRegistry): Promise<SwarmSession> => {
    const opened = await open(acpAgents);
    sessions.push(opened);
    return opened;
  };
  const session = await track(options.acpAgents);
  t.after(async () => {
    for (const opened of sessions.reverse()) {
      await opened.close({ discard: true }).catch(() => undefined);
    }
    await rm(base, { recursive: true, force: true });
  });
  return {
    session,
    usage,
    coordinatorSwitches,
    coordinatorCwd,
    reopen: (acpAgents) => track(acpAgents),
  };
};

const waitForState = (session: SwarmSession, name: string, state: string): Promise<unknown> =>
  waitFor(
    () => session.roster.get(name),
    (member) => member !== undefined && member.state === state,
    `roster state ${state} for ${name}`,
  );

test("a worker on a configured ACP agent runs its command verbatim, prepends the system prompt once, and records its own provider", {
  timeout: 15_000,
}, async (t) => {
  const env = await createAgyEnv({
    models: ["m1"],
    turns: [{ updates: [chunk("first reply")] }, { updates: [chunk("second reply")] }],
  });
  t.after(async () => {
    await rm(env.dir, { recursive: true, force: true });
  });
  const { session, usage } = await createSessionHarness(t, {
    acpAgents: { custom: { command: env.command } },
  });

  const added = await session.actions.add("coordinator", {
    name: "w1",
    brief: "do task 1",
    model: "custom#m1",
  });
  assert.equal(added.members[0]?.name, "w1");
  await waitForState(session, "w1", "waiting");
  const firstPosts = await waitFor(
    () => readBoardFile(session.swarmDir),
    (posts) => posts.some((post) => post.member === "w1" && post.text === "first reply"),
    "the first reply post",
  );
  assert.deepEqual(firstPosts.find((post) => post.member === "w1")?.mentions, ["coordinator"]);

  await session.actions.post("coordinator", "@w1 follow up");
  await waitFor(
    () => readBoardFile(session.swarmDir),
    (posts) => posts.some((post) => post.member === "w1" && post.text === "second reply"),
    "the second reply post",
  );
  await waitForState(session, "w1", "waiting");

  const entries = await env.log();
  const starts = startsOf(entries);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0]?.argv, env.command.slice(2));
  assert.equal(starts[0]?.argv?.includes("acp"), false);
  assert.equal(starts[0]?.argv?.includes("--dangerously-skip-permissions"), false);

  const messages = messagesOf(entries);
  const newParams = requestsFor(messages, "session/new")[0]?.params;
  assert.ok(newParams !== undefined);
  assert.equal(Object.hasOwn(newParams, "_meta"), false);
  const prompts = promptTexts(messages);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0]?.startsWith(ACP_PROMPT_START));
  assert.ok(prompts[0]?.includes("\n\ndo task 1"));
  assert.ok(prompts[0]?.includes('\n\nYou are "w1"'));
  assert.ok(prompts[1]?.includes("follow up"));
  assert.equal(prompts[1]?.includes("Agent Client Protocol (ACP)"), false);

  const replies = (await readBoardFile(session.swarmDir)).filter((post) => post.member === "w1");
  assert.equal(replies.length, 2);
  for (const reply of replies) assert.deepEqual(reply.mentions, ["coordinator"]);

  const records = usage.filter((record) => record.note === "w1");
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.provider, "custom");
    assert.equal(record.model, "m1");
  }

  const sessionFile = session.roster.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");
  const transcript = await new TranscriptFileReader().read(sessionFile);
  assert.equal(transcript.kind, "messages");
  if (transcript.kind === "messages") {
    const assistant = transcript.messages.find((message) => message.role === "assistant") as
      | { api?: unknown; provider?: unknown }
      | undefined;
    assert.ok(assistant !== undefined);
    assert.equal(assistant.api, "custom-acp");
    assert.equal(assistant.provider, "custom");
    const user = transcript.messages.find((message) => message.role === "user");
    assert.ok(user !== undefined);
    assert.ok(contentText(user).startsWith("do task 1"));
    assert.ok(contentText(user).includes('You are "w1"'));
  }
});

test("a custom thinkingConfigId applies explicit and default levels while an omitted one skips config options", {
  timeout: 20_000,
}, async (t) => {
  const effortEnv = await createAgyEnv({
    models: ["m1", "m2"],
    levels: ["low", "medium", "high"],
    thinkingConfigId: "reasoning_effort",
    turns: [{ updates: [chunk("w1 reply")] }, { updates: [chunk("w1 continued")] }],
  });
  const plainEnv = await createAgyEnv({
    models: ["m1", "m2"],
    levels: ["low", "medium", "high"],
    turns: [{ updates: [chunk("[done] w2 first")] }, { updates: [chunk("[done] w2 switched")] }],
  });
  t.after(async () => {
    await rm(effortEnv.dir, { recursive: true, force: true });
    await rm(plainEnv.dir, { recursive: true, force: true });
  });
  const { session } = await createSessionHarness(t, {
    acpAgents: {
      effort: { command: effortEnv.command, thinkingConfigId: "reasoning_effort" },
      plain: { command: plainEnv.command },
    },
    workerThinkingLevel: "medium",
  });

  await session.actions.add("coordinator", {
    name: "w1",
    brief: "one",
    model: "effort#m1:high",
  });
  await waitForState(session, "w1", "waiting");
  const switchedEffort = await session.actions.model("coordinator", {
    name: "w1",
    model: "effort#m2",
  });
  assert.equal(switchedEffort.model, "effort#m2");
  await waitForState(session, "w1", "waiting");
  const effortMessages = messagesOf(await effortEnv.log());
  assert.deepEqual(
    requestsFor(effortMessages, "session/set_config_option").map((message) => message.params),
    [
      { sessionId: "s-1", configId: "reasoning_effort", value: "high" },
      { sessionId: "s-1", configId: "reasoning_effort", value: "medium" },
    ],
  );
  assert.equal(
    requestsFor(effortMessages, "session/set_config_option").some(
      (message) =>
        (message.params as { configId?: unknown } | undefined)?.configId === "thought_level",
    ),
    false,
  );

  await session.actions.add("coordinator", {
    name: "w2",
    brief: "two",
    model: "plain#m1",
  });
  await waitForState(session, "w2", "waiting");
  assert.equal(
    requestsFor(messagesOf(await plainEnv.log()), "session/set_config_option").length,
    0,
  );

  await assert.rejects(
    session.actions.model("coordinator", { name: "w2", model: "plain#m2:high" }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("plain") && message.includes("thinking");
    },
  );
  assert.equal(session.roster.get("w2")?.model, "plain#m1");
  assert.deepEqual(
    requestsFor(messagesOf(await plainEnv.log()), "session/set_model").map(
      (message) => (message.params as { modelId?: unknown } | undefined)?.modelId,
    ),
    ["m1"],
  );

  const switchedPlain = await session.actions.model("coordinator", {
    name: "w2",
    model: "plain#m2",
  });
  assert.equal(switchedPlain.model, "plain#m2");
  await waitForState(session, "w2", "waiting");
  const plainMessages = messagesOf(await plainEnv.log());
  assert.deepEqual(
    requestsFor(plainMessages, "session/set_model").map(
      (message) => (message.params as { modelId?: unknown } | undefined)?.modelId,
    ),
    ["m1", "m2"],
  );
  assert.equal(requestsFor(plainMessages, "session/set_config_option").length, 0);
  assert.equal(session.roster.get("w2")?.model, "plain#m2");

  await assert.rejects(
    session.actions.add("coordinator", {
      name: "w3",
      brief: "three",
      model: "plain#m1:high",
    }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("plain") && message.includes("thinking");
    },
  );
  assert.equal(session.roster.get("w3"), undefined);

  assert.equal(await session.runtime.reclaimSlots(1), 1);
  assert.equal(session.roster.get("w2")?.state, "stopped");
  const storedBefore = JSON.parse(
    await readFile(path.join(session.swarmDir, "roster.json"), "utf8"),
  ) as { members: { name: string; model: string | null }[] };
  assert.equal(storedBefore.members.find((member) => member.name === "w2")?.model, "plain#m2");
  await assert.rejects(
    session.actions.model("coordinator", { name: "w2", model: "plain#m2:high" }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("plain") && message.includes("thinking");
    },
  );
  const storedAfter = JSON.parse(
    await readFile(path.join(session.swarmDir, "roster.json"), "utf8"),
  ) as { members: { name: string; model: string | null }[] };
  assert.equal(storedAfter.members.find((member) => member.name === "w2")?.model, "plain#m2");
});

test("unknown ACP agents, empty models, and cross-agent switches are refused while same-agent switches succeed", {
  timeout: 20_000,
}, async (t) => {
  const env = await createAgyEnv({
    models: ["m1", "m2"],
    turns: [
      { updates: [chunk("ready")] },
      { updates: [chunk("[done] w2")] },
      { updates: [chunk("[done] w1 switched")] },
    ],
  });
  t.after(async () => {
    await rm(env.dir, { recursive: true, force: true });
  });
  const { session } = await createSessionHarness(t, {
    acpAgents: { custom: { command: env.command } },
  });
  await session.actions.add("coordinator", {
    name: "w1",
    brief: "one",
    model: "custom#m1",
  });
  await waitForState(session, "w1", "waiting");
  await session.actions.add("coordinator", {
    name: "w2",
    brief: "two",
    model: "custom#m1",
  });
  await waitForState(session, "w2", "waiting");
  assert.equal(await session.runtime.reclaimSlots(1), 1);
  assert.equal(session.roster.get("w2")?.state, "stopped");

  const attempts: [string, string, (error: Error) => boolean][] = [
    [
      "bad1",
      "unknown#m1",
      (error) =>
        error.message.includes('unknown ACP agent "unknown"') &&
        error.message.includes("agy") &&
        error.message.includes("custom"),
    ],
    [
      "bad2",
      "#m1",
      (error) =>
        error.message.includes("unknown ACP agent") &&
        error.message.includes("agy") &&
        error.message.includes("custom"),
    ],
    [
      "bad3",
      "constructor#m1",
      (error) =>
        error.message.includes("constructor") &&
        error.message.includes("agy") &&
        error.message.includes("custom"),
    ],
    ["bad4", "custom#", (error) => error.message.includes('needs a model name after "custom#"')],
    ["bad5", "agy#", (error) => error.message.includes('needs a model name after "agy#"')],
  ];
  for (const [name, model, accept] of attempts) {
    await assert.rejects(
      session.actions.add("coordinator", { name, brief: "x", model }),
      (error: unknown) => error instanceof Error && accept(error),
      model,
    );
    assert.equal(session.roster.get(name), undefined);
  }

  await assert.rejects(
    session.actions.model("coordinator", { name: "w1", model: "agy#m1" }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("custom") && message.includes("agy");
    },
  );
  assert.equal(session.roster.get("w1")?.model, "custom#m1");
  await assert.rejects(
    session.actions.model("coordinator", { name: "w1", model: "faux/faux-1" }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("custom") && message.includes("Pi");
    },
  );
  assert.equal(session.roster.get("w1")?.model, "custom#m1");

  const liveSwitch = await session.actions.model("coordinator", {
    name: "w1",
    model: "custom#m2",
  });
  assert.equal(liveSwitch.model, "custom#m2");
  await waitForState(session, "w1", "waiting");
  assert.equal(session.roster.get("w1")?.model, "custom#m2");
  const entries = await env.log();
  const w1Pid = startsOf(entries)[0]?.pid;
  assert.ok(w1Pid !== undefined);
  assert.deepEqual(
    requestsFor(messagesOf(entries, w1Pid), "session/set_model").map(
      (message) => (message.params as { modelId?: unknown } | undefined)?.modelId,
    ),
    ["m1", "m2"],
  );

  const stoppedSwitch = await session.actions.model("coordinator", {
    name: "w2",
    model: "custom#m2",
  });
  assert.equal(stoppedSwitch.model, "custom#m2");
  assert.equal(stoppedSwitch.switched, "stopped");
  assert.equal(session.roster.get("w2")?.model, "custom#m2");
  assert.equal(startsOf(await env.log()).length, 2);
});

test("reviving a stopped worker on an ACP agent without session/resume fails cleanly and stays stopped", {
  timeout: 15_000,
}, async (t) => {
  const env = await createAgyEnv({
    sessionId: "s-1",
    turns: [{ updates: [chunk("[done] ready")] }],
    resumeError: "Method not found",
    resumeErrorCode: -32601,
  });
  t.after(async () => {
    await rm(env.dir, { recursive: true, force: true });
  });
  const { session } = await createSessionHarness(t, {
    acpAgents: { custom: { command: env.command } },
  });
  await session.actions.add("coordinator", {
    name: "w1",
    brief: "one",
    model: "custom#m1",
  });
  await waitFor(
    () => readBoardFile(session.swarmDir),
    (posts) => posts.some((post) => post.member === "w1" && post.text === "[done] ready"),
    "the ready reply",
  );
  await waitForState(session, "w1", "waiting");
  assert.equal(await session.runtime.reclaimSlots(1), 1);
  assert.equal(session.roster.get("w1")?.state, "stopped");
  assert.equal(session.roster.get("w1")?.status, "stopped");

  await session.actions.post("coordinator", "@w1 wake up");
  const posts = await waitFor(
    () => readBoardFile(session.swarmDir),
    (all) => all.some((post) => post.member === "w1" && post.text.includes("session/resume")),
    "the failed revival notice",
  );
  const notices = posts.filter(
    (post) => post.member === "w1" && post.text.includes("session/resume"),
  );
  assert.equal(notices.length, 1);
  const notice = notices[0];
  assert.ok(notice !== undefined);
  assert.ok(notice.text.includes("custom"));
  assert.deepEqual(notice.mentions, ["coordinator"]);

  const row = session.roster.get("w1");
  assert.equal(row?.state, "stopped");
  assert.equal(row?.status, "stopped");
  const persisted = JSON.parse(
    await readFile(path.join(session.swarmDir, "roster.json"), "utf8"),
  ) as { members: { name: string; status: string }[] };
  assert.equal(persisted.members.find((member) => member.name === "w1")?.status, "stopped");
});

test("a stopped ACP worker whose agent was removed is not mistaken for a Pi worker", {
  timeout: 20_000,
}, async (t) => {
  const env = await createAgyEnv({
    models: ["m1"],
    turns: [{ updates: [chunk("[done] ready")] }],
  });
  t.after(async () => {
    await rm(env.dir, { recursive: true, force: true });
  });
  const harness = await createSessionHarness(t, {
    acpAgents: { custom: { command: env.command } },
  });
  await harness.session.actions.add("coordinator", {
    name: "w1",
    brief: "one",
    model: "custom#m1",
  });
  await waitForState(harness.session, "w1", "waiting");
  assert.equal(await harness.session.runtime.reclaimSlots(1), 1);
  assert.equal(harness.session.roster.get("w1")?.state, "stopped");
  await harness.session.close();

  const session = await harness.reopen({});
  assert.equal(session.roster.get("w1")?.state, "stopped");
  assert.equal(session.roster.get("w1")?.model, "custom#m1");
  const rosterPath = path.join(session.swarmDir, "roster.json");
  const persistedBefore = await readFile(rosterPath, "utf8");
  const startsBefore = startsOf(await env.log()).length;

  await assert.rejects(
    session.actions.model("coordinator", { name: "w1", model: "faux/faux-1" }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("custom") && message.includes("Pi");
    },
  );
  assert.equal(await readFile(rosterPath, "utf8"), persistedBefore);

  await assert.rejects(
    session.actions.model("coordinator", { name: "w1", model: "agy#m1" }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("custom") && message.includes("agy") && !message.includes("Pi");
    },
  );
  assert.equal(await readFile(rosterPath, "utf8"), persistedBefore);
  await assert.rejects(
    session.runtime.switchModel("coordinator", "w1", "agy#m1"),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("custom") && message.includes("agy") && !message.includes("Pi");
    },
  );
  assert.equal(await readFile(rosterPath, "utf8"), persistedBefore);

  await assert.rejects(
    session.actions.add("coordinator", {
      name: "w2",
      brief: "x",
      model: "faux/faux-1",
      fork: "w1",
    }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("custom") && message.includes("fork");
    },
  );
  assert.equal(session.roster.get("w2"), undefined);
  assert.equal(await readFile(rosterPath, "utf8"), persistedBefore);
  assert.equal(startsOf(await env.log()).length, startsBefore);
});

test("the built-in agy profile keeps antigravity metadata and thought_level while ACP fork, coordinator, and monitor guards refuse every agent", {
  timeout: 20_000,
}, async (t) => {
  const env = await createAgyEnv({
    models: ["m1"],
    turns: [{ updates: [chunk("ready")] }, { updates: [chunk("[done] w2")] }],
  });
  t.after(async () => {
    await rm(env.dir, { recursive: true, force: true });
  });
  const { session, coordinatorSwitches } = await createSessionHarness(t, {
    acpAgents: {
      agy: { ...DEFAULT_ACP_AGENTS.agy, command: env.command },
      custom: { command: env.command },
    },
  });
  await session.actions.add("coordinator", {
    name: "w1",
    brief: "one",
    model: "custom#m1",
  });
  await waitForState(session, "w1", "waiting");

  await session.actions.add("coordinator", {
    name: "w2",
    brief: "two",
    model: "agy#m1:medium",
  });
  await waitForState(session, "w2", "waiting");
  const entries = await env.log();
  const agyNew = entries.find(
    (entry) =>
      entry.kind === "message" &&
      entry.message?.method === "session/new" &&
      typeof (
        entry.message.params as
          | { _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } } }
          | undefined
      )?._meta?.antigravity?.systemPrompt?.append === "string",
  );
  assert.ok(agyNew?.pid !== undefined);
  const agyMessages = messagesOf(entries, agyNew.pid);
  const append = (
    agyNew.message?.params as
      | { _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } } }
      | undefined
  )?._meta?.antigravity?.systemPrompt?.append;
  assert.ok(typeof append === "string" && append.startsWith(ACP_PROMPT_START));
  assert.deepEqual(
    requestsFor(agyMessages, "session/set_config_option").map((message) => message.params),
    [{ sessionId: "s-1", configId: "thought_level", value: "medium" }],
  );

  const snapshot = () =>
    session.roster
      .members()
      .map((member) => ({
        name: member.name,
        model: member.model,
        status: member.status,
        state: member.state,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  const before = snapshot();
  const startsBefore = startsOf(await env.log()).length;
  const coordinatorModel = session.roster.get("coordinator")?.model;
  const attempts: [string, () => Promise<unknown>][] = [
    [
      "fork into custom",
      () =>
        session.actions.add("coordinator", {
          name: "w3",
          brief: "x",
          model: "custom#m1",
          fork: "coordinator",
        }),
    ],
    [
      "fork from custom",
      () =>
        session.actions.add("coordinator", {
          name: "w4",
          brief: "x",
          model: "faux/faux-1",
          fork: "w1",
        }),
    ],
    [
      "monitor on custom",
      () =>
        session.actions.add("coordinator", {
          name: "monitor",
          brief: "x",
          model: "custom#m1",
        }),
    ],
    ["coordinator on custom", () => session.actions.model("coordinator", { model: "custom#m1" })],
  ];
  for (const [label, attempt] of attempts) {
    await assert.rejects(
      attempt(),
      (error: unknown) => error instanceof Error && error.message.includes("custom"),
      label,
    );
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(session.roster.get("w3"), undefined);
  assert.equal(session.roster.get("w4"), undefined);
  assert.equal(session.roster.get("monitor"), undefined);
  assert.equal(session.roster.get("coordinator")?.model, coordinatorModel);
  assert.deepEqual(coordinatorSwitches, []);
  assert.equal(startsOf(await env.log()).length, startsBefore);
});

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
  // "quota" classifies non-retryable, so the failed turn stops the worker.
  await awaitRow(harness, "w1", (member) => member.state === "stopped");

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
  // The process is gone, so the crash stops the worker; the refused resume leaves it stopped.
  await awaitRow(harness, "w1", (member) => member.state === "stopped");

  await harness.runtime.post("coordinator", "@w1 two");
  await postFrom(harness, "w1", (post) => post.text.includes("gone"), "refused resume report");
  await awaitRow(harness, "w1", (member) => member.state === "stopped");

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
    turns: [
      { updates: [chunk("[done] one")] },
      { promptError: "429 rate limit exceeded: retry after 20s" },
    ],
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

const streamingText = (runtime: SwarmSession["runtime"], name: string): string =>
  contentText(runtime.transcript(name)?.streaming);

const promptCount = async (env: AgyEnv): Promise<number> =>
  promptTexts(messagesOf(await env.log())).length;

test("a mid-turn mention on a default-steer ACP worker injects a second prompt without cancelling, finishes the running tool call, posts one final reply, and sums usage", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    turns: [
      {
        updates: [toolCall("t1", "bash")],
        holdUntilNextPrompt: true,
        onNextPromptUpdates: [toolDone("t1", "STEP1_DONE")],
        response: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 10,
            totalTokens: 120,
          },
        },
      },
      {
        updates: [chunk("[done] steered")],
        response: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 30,
            outputTokens: 15,
            cachedReadTokens: 80,
            cachedWriteTokens: 0,
            thoughtTokens: 5,
            totalTokens: 125,
          },
        },
      },
    ],
  });
  await addWorker(harness, { name: "w1", brief: "work", model: "agy#m1" });
  await waitFor(
    () => harness.runtime.transcript("w1")?.pendingToolCalls,
    (pending) => pending?.has("t1") ?? false,
    "w1's running tool call",
  );

  await harness.runtime.post("coordinator", "@w1 skip step 2");
  await postFrom(harness, "w1", (post) => post.text === "[done] steered", "w1's steered reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const messages = messagesOf(await env.log());
  assert.equal(requestsFor(messages, "session/cancel").length, 0);
  const prompts = promptTexts(messages);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]?.includes("skip step 2"), prompts[1]);
  const toolResult = harness.runtime
    .transcript("w1")
    ?.messages.find(
      (message): message is ToolResultMessage =>
        message.role === "toolResult" && message.toolCallId === "t1",
    );
  assert.ok(toolResult !== undefined, "the transcript keeps the tool result");
  assert.equal(toolResult.isError, false);
  assert.ok(contentText(toolResult).includes("STEP1_DONE"), contentText(toolResult));
  const posts = await readBoardFile(harness.swarmDir);
  const w1Posts = posts.filter((post) => post.member === "w1");
  assert.equal(w1Posts.length, 1);
  assert.equal(w1Posts[0]?.text, "[done] steered");
  assert.deepEqual(w1Posts[0]?.mentions, ["coordinator"]);
  assert.equal(
    posts.some((post) => post.text.includes("ended its turn without a reply")),
    false,
  );
  const records = harness.usage.filter((record) => record.note === "w1");
  assert.equal(records.length, 1);
  assert.deepEqual(
    {
      input: records[0]?.usage.input,
      output: records[0]?.usage.output,
      cacheRead: records[0]?.usage.cacheRead,
      cacheWrite: records[0]?.usage.cacheWrite,
      reasoning: records[0]?.usage.reasoning,
      totalTokens: records[0]?.usage.totalTokens,
    },
    { input: 130, output: 35, cacheRead: 80, cacheWrite: 0, reasoning: 15, totalTokens: 245 },
  );
});

test("multiple mid-turn mentions in one turn are each injected once in order without a redundant follow-up turn", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    turns: [
      { holdUntilNextPrompt: true },
      { holdUntilNextPrompt: true },
      { updates: [chunk("[done] final")] },
    ],
  });
  await addWorker(harness, { name: "w1", brief: "work", model: "agy#m1" });
  await waitFor(
    () => promptCount(env),
    (count) => count >= 1,
    "turn 1's prompt",
  );

  await harness.runtime.post("coordinator", "@w1 first steer");
  await waitFor(
    () => promptCount(env),
    (count) => count >= 2,
    "the first injected prompt",
  );
  await harness.runtime.post("coordinator", "@w1 second steer");
  await postFrom(harness, "w1", (post) => post.text === "[done] final", "w1's final reply");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  await new Promise((resolve) => setTimeout(resolve, 50));

  const messages = messagesOf(await env.log());
  const prompts = promptTexts(messages);
  assert.equal(prompts.length, 3);
  assert.ok(prompts[1]?.includes("first steer"), prompts[1]);
  assert.ok(prompts[2]?.includes("second steer"), prompts[2]);
  // Each mention reaches exactly one prompt: a batch left in the pending queue after
  // injecting would be re-delivered with the next prompt, duplicating its text.
  const occurrences = (needle: string) =>
    prompts.reduce((total, text) => total + text.split(needle).length - 1, 0);
  assert.equal(occurrences("first steer"), 1, prompts.join(" | "));
  assert.equal(occurrences("second steer"), 1, prompts.join(" | "));
  assert.equal(requestsFor(messages, "session/cancel").length, 0);
  const w1Posts = (await readBoardFile(harness.swarmDir)).filter((post) => post.member === "w1");
  assert.deepEqual(
    w1Posts.map((post) => post.text),
    ["[done] final"],
  );
});

test("a refused injected prompt in the same chunk as the earlier prompt's end preserves the earlier reply and delivers the mention next turn", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    turns: [
      { updates: [chunk("original reply")], refuseConcurrentAndEndSameChunk: true },
      {},
      { updates: [chunk("[done] after refusal")] },
    ],
  });
  await addWorker(harness, { name: "w1", brief: "work", model: "agy#m1" });
  await waitFor(
    () => streamingText(harness.runtime, "w1"),
    (text) => text.includes("original reply"),
    "w1's original streamed reply",
  );

  await harness.runtime.post("coordinator", "@w1 retry later");
  await postFrom(
    harness,
    "w1",
    (post) => post.text === "[done] after refusal",
    "w1's after-refusal reply",
  );
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const posts = await readBoardFile(harness.swarmDir);
  const w1Posts = posts.filter((post) => post.member === "w1");
  assert.deepEqual(
    w1Posts.map((post) => post.text),
    ["original reply", "[done] after refusal"],
  );
  assert.equal(
    posts.some((post) => post.text.includes("ended its turn without a reply")),
    false,
  );
  assert.equal(
    posts.some((post) => post.text.includes("failed and is waiting")),
    false,
  );
  const prompts = promptTexts(messagesOf(await env.log()));
  assert.equal(prompts.length, 3);
  assert.ok(prompts[2]?.includes("retry later"), prompts[2]);
  assert.equal(requestsFor(messagesOf(await env.log()), "session/cancel").length, 0);
});

test("after a refusal, a second mid-turn mention stays queued until settlement and both mentions arrive together in the next turn", {
  timeout: 15_000,
}, async (t) => {
  const gateDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-acp-refusal-gates-"));
  t.after(async () => {
    await rm(gateDir, { recursive: true, force: true });
  });
  const gate = path.join(gateDir, "gate");
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    turns: [
      {
        updates: [chunk("turn 1 done")],
        holdUntilFile: gate,
        refuseConcurrentPrompt: true,
      },
      {},
      { updates: [chunk("[done] both received")] },
    ],
  });
  await addWorker(harness, { name: "w1", brief: "work", model: "agy#m1" });
  await waitFor(
    () => promptCount(env),
    (count) => count >= 1,
    "turn 1's prompt",
  );

  await harness.runtime.post("coordinator", "@w1 m1");
  await waitFor(
    () => promptCount(env),
    (count) => count >= 2,
    "the refused injected prompt",
  );
  await harness.runtime.post("coordinator", "@w1 m2");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await promptCount(env), 2, "no mid-turn prompt is attempted for the second mention");

  await writeFile(gate, "go");
  await postFrom(
    harness,
    "w1",
    (post) => post.text === "[done] both received",
    "w1's both-received reply",
  );
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const prompts = promptTexts(messagesOf(await env.log()));
  assert.equal(prompts.length, 3);
  assert.ok(prompts[2]?.includes("@w1 m1"), prompts[2]);
  assert.ok(prompts[2]?.includes("@w1 m2"), prompts[2]);
  assert.ok(
    (prompts[2]?.indexOf("@w1 m1") ?? -1) < (prompts[2]?.indexOf("@w1 m2") ?? -1),
    prompts[2],
  );
  const w1Posts = (await readBoardFile(harness.swarmDir)).filter((post) => post.member === "w1");
  assert.deepEqual(
    w1Posts.map((post) => post.text),
    ["turn 1 done", "[done] both received"],
  );
});

test("killing an ACP worker with two prompts open settles once, sends no further prompt, and closes the process", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    turns: [
      { holdUntilCancel: true, updates: [chunk("partial work")] },
      { holdUntilCancel: true },
      { updates: [chunk("should not run")] },
    ],
  });
  await addWorker(harness, { name: "w1", brief: "work", model: "agy#m1" });
  await waitFor(
    () => promptCount(env),
    (count) => count >= 1,
    "turn 1's prompt",
  );
  await harness.runtime.post("coordinator", "@w1 steer");
  await waitFor(
    () => promptCount(env),
    (count) => count >= 2,
    "the injected prompt",
  );

  const killed = await harness.actions.kill("coordinator", "w1");
  assert.equal(killed.killed[0]?.name, "w1");
  assert.equal(harness.roster.get("w1")?.status, "killed");

  const entries = await env.log();
  const messages = messagesOf(entries);
  assert.equal(promptTexts(messages).length, 2);
  assert.equal(requestsFor(messages, "session/cancel").length, 1);
  const pid = startsOf(entries)[0]?.pid;
  assert.ok(pid !== undefined);
  await waitForDead(pid);
  const posts = await readBoardFile(harness.swarmDir);
  assert.equal(
    posts.some((post) => post.text.includes("should not run")),
    false,
  );
});

test("steer queue defers mid-turn mentions on initial and revived turns while a revived default-steer worker injects", {
  timeout: 20_000,
}, async (t) => {
  const gateDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-acp-steer-gates-"));
  const gate1 = path.join(gateDir, "gate-1");
  const gate2 = path.join(gateDir, "gate-2");
  t.after(async () => {
    await rm(gateDir, { recursive: true, force: true });
  });
  const queueEnv = await createAgyEnv({
    models: ["m1"],
    turns: [
      { holdUntilFile: gate1, updates: [chunk("queue turn 1 done")] },
      { updates: [chunk("[done] queue turn 2")] },
      { holdUntilFile: gate2, updates: [chunk("queue turn 3 done")] },
      { updates: [chunk("[done] queue turn 4")] },
    ],
  });
  const injectEnv = await createAgyEnv({
    models: ["m1"],
    turns: [
      { updates: [chunk("[done] inj turn 1")] },
      { holdUntilNextPrompt: true },
      { updates: [chunk("[done] revived steered")] },
    ],
  });
  t.after(async () => {
    await rm(queueEnv.dir, { recursive: true, force: true });
    await rm(injectEnv.dir, { recursive: true, force: true });
  });
  const { session } = await createSessionHarness(t, {
    acpAgents: {
      slow: { command: queueEnv.command, steer: "queue" },
      inj: { command: injectEnv.command },
    },
  });

  await session.actions.add("coordinator", { name: "wq", brief: "work", model: "slow#m1" });
  await waitFor(
    () => streamingText(session.runtime, "wq"),
    (text) => text.includes("queue turn 1 done"),
    "queue turn 1's streamed output",
  );
  await session.actions.post("coordinator", "@wq next task");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(session.roster.get("wq")?.state, "working");
  await writeFile(gate1, "go");
  await waitFor(
    () => readBoardFile(session.swarmDir),
    (posts) => posts.some((post) => post.member === "wq" && post.text === "[done] queue turn 2"),
    "queue turn 2's reply post",
  );
  await waitForState(session, "wq", "waiting");

  assert.equal(await session.runtime.reclaimSlots(1), 1);
  await waitForState(session, "wq", "stopped");

  await session.actions.post("coordinator", "@wq revive");
  await waitFor(
    () => streamingText(session.runtime, "wq"),
    (text) => text.includes("queue turn 3 done"),
    "queue turn 3's streamed output",
  );
  await session.actions.post("coordinator", "@wq after revive");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(session.roster.get("wq")?.state, "working");
  await writeFile(gate2, "go");
  await waitFor(
    () => readBoardFile(session.swarmDir),
    (posts) => posts.some((post) => post.member === "wq" && post.text === "[done] queue turn 4"),
    "queue turn 4's reply post",
  );
  await waitForState(session, "wq", "waiting");

  await session.actions.add("coordinator", { name: "wi", brief: "work", model: "inj#m1" });
  await waitFor(
    () => readBoardFile(session.swarmDir),
    (posts) => posts.some((post) => post.member === "wi" && post.text === "[done] inj turn 1"),
    "inj turn 1's reply post",
  );
  await waitForState(session, "wi", "waiting");
  assert.equal(await session.runtime.reclaimSlots(1, new Set(["wq"])), 1);
  await waitForState(session, "wi", "stopped");

  await session.actions.post("coordinator", "@wi revive inj");
  await waitFor(
    async () => promptTexts(messagesOf(await injectEnv.log())),
    (prompts) => prompts.length >= 2,
    "the revived inj prompt",
  );
  await session.actions.post("coordinator", "@wi steer revived");
  await waitFor(
    () => readBoardFile(session.swarmDir),
    (posts) => posts.some((post) => post.member === "wi" && post.text === "[done] revived steered"),
    "wi's revived steered reply",
  );
  await waitForState(session, "wi", "waiting");

  const queueMessages = messagesOf(await queueEnv.log());
  assert.equal(requestsFor(queueMessages, "session/cancel").length, 0);
  const queuePrompts = promptTexts(queueMessages);
  assert.equal(queuePrompts.length, 4);
  assert.ok(queuePrompts[1]?.includes("next task"));
  assert.ok(queuePrompts[3]?.includes("after revive"));
  const posts = await readBoardFile(session.swarmDir);
  const wqPosts = posts.filter((post) => post.member === "wq");
  assert.deepEqual(
    wqPosts.map((post) => post.text),
    ["queue turn 1 done", "[done] queue turn 2", "queue turn 3 done", "[done] queue turn 4"],
  );

  const injectMessages = messagesOf(await injectEnv.log());
  assert.equal(requestsFor(injectMessages, "session/cancel").length, 0);
  const injectPrompts = promptTexts(injectMessages);
  assert.equal(injectPrompts.length, 3);
  assert.ok(injectPrompts[1]?.includes("revive inj"), injectPrompts[1]);
  assert.ok(injectPrompts[2]?.includes("steer revived"), injectPrompts[2]);
  const wiPosts = posts.filter((post) => post.member === "wi");
  assert.deepEqual(
    wiPosts.map((post) => post.text),
    ["[done] inj turn 1", "[done] revived steered"],
  );
  assert.equal(session.roster.get("wq")?.state, "waiting");
  assert.equal(session.roster.get("wi")?.state, "waiting");
});

test("a turn error with an injected mention in flight re-queues the mention for the recovery turn", {
  timeout: 15_000,
}, async (t) => {
  const { env, harness } = await withAgyHarness(t, {
    models: ["m1"],
    turns: [
      { holdUntilNextPrompt: true },
      { promptError: "503 overloaded" },
      { updates: [chunk("[done] recovered with steer")] },
    ],
  });
  await addWorker(harness, { name: "w1", brief: "work", model: "agy#m1" });
  await waitFor(
    () => promptCount(env),
    (count) => count >= 1,
    "turn 1's prompt",
  );

  await harness.runtime.post("coordinator", "@w1 steer-before-error");
  await postFrom(
    harness,
    "w1",
    (post) => post.text === "[done] recovered with steer",
    "w1's recovery reply",
  );
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const posts = await readBoardFile(harness.swarmDir);
  const failure = posts.find(
    (post) =>
      post.member === "w1" &&
      post.text.includes("503 overloaded") &&
      post.mentions.includes("coordinator"),
  );
  assert.ok(failure !== undefined, JSON.stringify(posts.filter((post) => post.member === "w1")));
  const prompts = promptTexts(messagesOf(await env.log()));
  assert.equal(prompts.length, 3);
  assert.ok(prompts[1]?.includes("steer-before-error"), prompts[1]);
  assert.ok(prompts[2]?.includes("steer-before-error"), prompts[2]);
  assert.equal(prompts[2]?.split("steer-before-error").length - 1, 1);
});
