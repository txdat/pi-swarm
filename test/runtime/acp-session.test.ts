import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  AssistantMessage,
  Model,
  TextContent,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { AcpClient } from "../../src/runtime/acp-client.ts";
import { DEFAULT_ACP_AGENTS } from "../../src/runtime/acp-registry.ts";
import {
  type AcpSessionConfig,
  reopenAcpSession,
  startAcpSession,
} from "../../src/runtime/acp-session.ts";
import type {
  WorkerModel,
  WorkerSession,
  WorkerThinkingLevel,
} from "../../src/runtime/worker-session.ts";
import { PLAIN } from "../../src/ui/overview.ts";
import { TranscriptView } from "../../src/ui/transcript.ts";
import { TranscriptFileReader } from "../../src/ui/transcript-source.ts";
import {
  ensureTheme,
  expandKeys,
  fakeTranscripts,
  fakeTui,
  member,
  settingsDefaults,
  strip,
} from "../ui/transcript-fixture.ts";

const FAKE_ACP = fileURLToPath(new URL("./fake-acp-server.ts", import.meta.url));

interface FakeTurn {
  updates?: unknown[];
  response?: { stopReason?: string; usage?: Record<string, number> };
  holdUntilFile?: string;
  holdUntilCancel?: boolean;
  holdUntilNextPrompt?: boolean;
  onNextPromptUpdates?: unknown[];
  refuseConcurrentPrompt?: boolean;
  refuseConcurrentAndEndSameChunk?: boolean;
  incomingRequests?: { method: string; params?: unknown }[];
  lateRequest?: { delayMs: number; requestId: number; method: string; params?: unknown };
  crashAfterChunk?: { after: number; code: number; stderr?: string };
}

interface FakeScenario {
  sessionId?: string;
  models?: string[];
  levels?: string[];
  thinkingConfigId?: string;
  turns?: FakeTurn[];
  resumeError?: string;
  resumeErrorCode?: number;
  resumeErrors?: (string | null)[];
  ignoreCancel?: boolean;
  exitOnStdinCloseMs?: number;
  ignoreStdinClose?: boolean;
  holdStdioMs?: number;
  holderPidFile?: string;
}

interface LogMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface LogEntry {
  kind: "start" | "message" | "stdin-close";
  pid?: number;
  argv?: string[];
  cwd?: string;
  message?: LogMessage;
}

interface AcpEnv {
  workspace: string;
  sessionDir: string;
  command: readonly string[];
  setScenario(scenario: FakeScenario): Promise<void>;
  log(): Promise<LogEntry[]>;
}

type CapturedEvent = { event: AgentSessionEvent; isStreaming: boolean };

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const waitFor = async <T>(
  probe: () => Promise<T> | T,
  accept: (value: T) => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<T> => {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (accept(value)) return value;
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
};

const createEnv = async (t: TestContext, scenario: FakeScenario = {}): Promise<AcpEnv> => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "pi-swarm-acp-")));
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const workspace = path.join(base, "workspace");
  const sessionDir = path.join(base, "sessions");
  await mkdir(workspace, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const scenarioPath = path.join(workspace, ".fake-acp-scenario.json");
  const logPath = path.join(workspace, ".fake-acp.log");
  await writeFile(scenarioPath, JSON.stringify(scenario));
  return {
    workspace,
    sessionDir,
    command: [process.execPath, FAKE_ACP],
    setScenario: async (next) => {
      await writeFile(scenarioPath, JSON.stringify(next));
    },
    log: async (): Promise<LogEntry[]> => {
      try {
        const text = await readFile(logPath, "utf8");
        return text
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as LogEntry);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
};

const configFor = (env: AcpEnv, extra: Partial<AcpSessionConfig> = {}): AcpSessionConfig => ({
  sessionDir: env.sessionDir,
  agent: "agy",
  profile: { ...DEFAULT_ACP_AGENTS.agy, command: env.command },
  ...extra,
});

const track = (t: TestContext, session: WorkerSession): WorkerSession => {
  t.after(async () => {
    try {
      await session.dispose();
    } catch {
      // Cleanup continues even when a session cannot close.
    }
  });
  return session;
};

const openSession = async (
  t: TestContext,
  env: AcpEnv,
  options: {
    model?: string;
    thinkingLevel?: WorkerThinkingLevel;
    config?: Partial<AcpSessionConfig>;
  } = {},
): Promise<WorkerSession> => {
  const session = await startAcpSession(configFor(env, options.config), {
    cwd: env.workspace,
    model: options.model ?? "m1",
    ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
  });
  return track(t, session);
};

const modelFor = (id: string): Model<"agy-acp"> => ({
  id,
  name: id,
  api: "agy-acp",
  provider: "agy",
  baseUrl: "",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 0,
  maxTokens: 0,
});

const modelForAgent = (agent: string, id: string): WorkerModel => ({
  ...modelFor(id),
  api: `${agent}-acp`,
  provider: agent,
});

const contentText = (message: unknown): string => {
  const content =
    typeof message === "object" && message !== null
      ? (message as { content?: unknown }).content
      : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is TextContent =>
        typeof block === "object" &&
        block !== null &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("");
};

const assistantTexts = (messages: readonly unknown[]): string[] =>
  messages
    .filter(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        (message as { role?: unknown }).role === "assistant",
    )
    .map((message) => contentText(message));

const serverMessages = (entries: readonly LogEntry[], pid?: number): LogMessage[] =>
  entries
    .filter((entry) => entry.kind === "message" && (pid === undefined || entry.pid === pid))
    .map((entry) => entry.message as LogMessage);

const requestsFor = (messages: readonly LogMessage[], method: string): LogMessage[] =>
  messages.filter((message) => message.method === method);

const logPids = (entries: readonly LogEntry[]): number[] =>
  entries
    .filter((entry) => entry.kind === "start" && entry.pid !== undefined)
    .map((entry) => entry.pid as number);

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const waitForDead = async (pid: number): Promise<void> => {
  await waitFor(
    () => pidAlive(pid),
    (alive) => !alive,
    `process ${pid} to exit`,
    3000,
  );
};

const waitForAllDead = async (env: AcpEnv): Promise<void> => {
  for (const pid of logPids(await env.log())) await waitForDead(pid);
};

const watch = (session: WorkerSession): CapturedEvent[] => {
  const seen: CapturedEvent[] = [];
  session.subscribe((event) => {
    seen.push({ event, isStreaming: session.isStreaming });
  });
  return seen;
};

const lastAssistant = (session: WorkerSession): AssistantMessage | undefined =>
  [...session.messages]
    .reverse()
    .find((message): message is AssistantMessage => message.role === "assistant");

const toolTurnScenario = (): FakeScenario => ({
  turns: [
    {
      updates: [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Look" } },
        {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          name: "run_command",
          title: "Run command",
          rawInput: { CommandLine: "echo hi" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "completed",
          content: [{ type: "text", text: "hi" }],
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All " } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "good" } },
      ],
      response: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          thoughtTokens: 5,
          cachedReadTokens: 40,
          cachedWriteTokens: 0,
          totalTokens: 160,
        },
      },
    },
  ],
});

test("opening a session spawns one ACP process in the workspace with the model and thinking level", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {});
  const session = await openSession(t, env, { thinkingLevel: "medium" });

  const entries = await env.log();
  const starts = entries.filter((entry) => entry.kind === "start");
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0]?.argv, env.command.slice(2));
  assert.equal(starts[0]?.cwd, env.workspace);
  assert.equal(session.sessionId, "s-1");

  const messages = serverMessages(entries);
  assert.deepEqual(
    messages.map((message) => message.method),
    ["initialize", "session/new", "session/set_model", "session/set_config_option"],
  );
  const newParams = messages[1]?.params;
  assert.ok(newParams !== undefined);
  assert.equal(newParams.cwd, env.workspace);
  assert.deepEqual(newParams.mcpServers, []);
  const meta = newParams._meta as
    | { antigravity?: { systemPrompt?: { append?: unknown } } }
    | undefined;
  const append = meta?.antigravity?.systemPrompt?.append;
  assert.equal(typeof append, "string");
  assert.ok(typeof append === "string" && append.length > 0);
  assert.deepEqual(messages[2]?.params, { sessionId: "s-1", modelId: "m1" });
  assert.deepEqual(messages[3]?.params, {
    sessionId: "s-1",
    configId: "thought_level",
    value: "medium",
  });
  await session.dispose();
});

test("opens that cannot succeed reject with the cause and leave no process", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, { models: ["m1"], levels: ["low", "high"] });
  const missing = path.join(env.workspace, "missing-acp-server");

  await assert.rejects(
    startAcpSession(
      configFor(env, { profile: { ...DEFAULT_ACP_AGENTS.agy, command: [missing] } }),
      { cwd: env.workspace, model: "m1" },
    ),
    (error: unknown) => error instanceof Error && error.message.includes(missing),
  );
  assert.deepEqual(await env.log(), []);

  await assert.rejects(
    startAcpSession(configFor(env), { cwd: env.workspace, model: "nope" }),
    (error: unknown) => error instanceof Error && error.message.includes("nope"),
  );
  await waitForAllDead(env);

  await assert.rejects(
    startAcpSession(configFor(env), {
      cwd: env.workspace,
      model: "m1",
      thinkingLevel: "off",
    }),
    (error: unknown) => error instanceof Error && error.message.includes("off"),
  );
  await waitForAllDead(env);

  const opened = await startAcpSession(configFor(env, { workerThinkingLevel: "off" }), {
    cwd: env.workspace,
    model: "m1",
  });
  t.after(async () => {
    try {
      await opened.dispose();
    } catch {
      // Cleanup continues even when the session cannot close.
    }
  });
  assert.equal(opened.model?.id, "m1");
  await opened.dispose();
  await waitForAllDead(env);
  const messages = serverMessages(await env.log());
  assert.ok(
    requestsFor(messages, "session/set_config_option").some(
      (message) => (message.params as Record<string, unknown>).value === "off",
    ),
  );
});

test("a prompt is accepted before its turn's answer arrives", { timeout: 10_000 }, async (t) => {
  const env = await createEnv(t, {});
  const releaseFile = path.join(env.workspace, "release");
  await env.setScenario({ turns: [{ holdUntilFile: releaseFile }] });
  const session = await openSession(t, env);

  let preflightCalls = 0;
  let streamingAtAcceptance: boolean | undefined;
  let fileAtAcceptance: boolean | undefined;
  let acceptedResolve!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptedResolve = resolve;
  });
  const prompt = session.prompt("go", {
    preflightResult: (disposition: string) => {
      preflightCalls += 1;
      assert.equal(disposition, "started");
      streamingAtAcceptance = session.isStreaming;
      fileAtAcceptance = existsSync(releaseFile);
      acceptedResolve();
    },
  });
  await accepted;

  assert.equal(preflightCalls, 1);
  assert.equal(streamingAtAcceptance, true);
  assert.equal(fileAtAcceptance, false);
  assert.equal(session.isStreaming, true);
  const messages = serverMessages(await env.log());
  assert.ok(messages.some((message) => message.method === "session/prompt"));

  await writeFile(releaseFile, "go");
  await prompt;
  assert.equal(session.isStreaming, false);
  await session.dispose();
});

test("a turn maps ACP chunks, a tool call and usage to Pi events in order", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, toolTurnScenario());
  const session = await openSession(t, env);
  const seen = watch(session);

  await session.prompt("go");

  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["user", "assistant", "toolResult", "assistant"],
  );
  assert.equal(contentText(session.messages[0] as { content: unknown }), "go");
  const firstAssistant = session.messages[1] as AssistantMessage;
  assert.equal(contentText(firstAssistant), "Look");
  const toolCall = firstAssistant.content.find(
    (block): block is ToolCall => block.type === "toolCall",
  );
  assert.ok(toolCall !== undefined);
  assert.equal(toolCall.id, "c1");
  assert.equal(toolCall.name, "run_command");
  assert.deepEqual(toolCall.arguments, { CommandLine: "echo hi" });
  const toolResult = session.messages[2] as ToolResultMessage;
  assert.equal(toolResult.toolCallId, "c1");
  assert.equal(toolResult.toolName, "run_command");
  assert.equal(contentText(toolResult), "hi");
  assert.equal(toolResult.isError, false);
  const finalAssistant = session.messages[3] as AssistantMessage;
  assert.equal(contentText(finalAssistant), "All good");

  const boundary = seen
    .map(({ event }) => {
      if (event.type === "agent_start") return "agent_start";
      if (event.type === "message_start" || event.type === "message_end") {
        if (event.message.role === "assistant") {
          return event.type === "message_end"
            ? `message_end:assistant:${contentText(event.message)}`
            : "message_start:assistant";
        }
        return `${event.type}:${event.message.role}`;
      }
      if (event.type === "tool_execution_start") return `tool_start:${event.toolCallId}`;
      if (event.type === "tool_execution_end") return `tool_end:${event.toolCallId}`;
      if (event.type === "agent_end") return "agent_end";
      if (event.type === "agent_settled") return "agent_settled";
      return undefined;
    })
    .filter((entry): entry is string => entry !== undefined);
  assert.deepEqual(boundary, [
    "agent_start",
    "message_start:user",
    "message_end:user",
    "message_start:assistant",
    "message_end:assistant:Look",
    "tool_start:c1",
    "tool_end:c1",
    "message_start:toolResult",
    "message_end:toolResult",
    "message_start:assistant",
    "message_end:assistant:All good",
    "agent_end",
    "agent_settled",
  ]);

  const updateTexts = seen
    .filter(
      (
        captured,
      ): captured is CapturedEvent & {
        event: Extract<AgentSessionEvent, { type: "message_update" }>;
      } => captured.event.type === "message_update",
    )
    .map(({ event }) => contentText(event.message));
  assert.deepEqual(updateTexts, ["Look", "All ", "All good"]);

  const toolStarts = seen.filter(({ event }) => event.type === "tool_execution_start");
  const toolEnds = seen.filter(({ event }) => event.type === "tool_execution_end");
  assert.equal(toolStarts.length, 1);
  assert.equal(toolEnds.length, 1);
  const toolEndEvent = toolEnds[0]?.event;
  assert.ok(toolEndEvent !== undefined && toolEndEvent.type === "tool_execution_end");
  assert.equal(toolEndEvent.isError, false);

  const agentEnds = seen.filter(({ event }) => event.type === "agent_end");
  assert.equal(agentEnds.length, 1);
  const agentEnd = agentEnds[0]?.event;
  assert.ok(agentEnd !== undefined && agentEnd.type === "agent_end");
  assert.equal(agentEnd.willRetry, false);
  assert.equal(agentEnd.messages.length, 1);
  const ended = agentEnd.messages[0] as AssistantMessage;
  assert.equal(contentText(ended), "All good");
  assert.equal(ended.stopReason, "stop");
  assert.deepEqual(ended.usage, {
    input: 100,
    output: 20,
    cacheRead: 40,
    cacheWrite: 0,
    reasoning: 5,
    totalTokens: 160,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  const settled = seen.filter(({ event }) => event.type === "agent_settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.isStreaming, false);
  assert.equal(settled[0]?.event.type, "agent_settled");
  assert.equal(session.isStreaming, false);
  assert.equal(session.state.pendingToolCalls.size, 0);
  await session.dispose();
});

test("a background turn keeps text before and after the tool result in separate assistant messages", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    turns: [
      {
        updates: [
          {
            sessionUpdate: "tool_call",
            toolCallId: "c1",
            name: "run_command",
            rawInput: { CommandLine: "sleep 1" },
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "s1",
            content: { type: "text", text: "Waiting" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "c1",
            status: "completed",
            content: [{ type: "text", text: "ok" }],
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "s2",
            content: { type: "text", text: "[done] " },
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "s2",
            content: { type: "text", text: "built" },
          },
        ],
      },
    ],
  });
  const session = await openSession(t, env);
  const seen = watch(session);

  await session.prompt("go");

  const nonEmptyAssistants = assistantTexts(session.messages).filter((text) => text.length > 0);
  assert.deepEqual(nonEmptyAssistants, ["Waiting", "[done] built"]);
  const toolResult = session.messages.find(
    (message): message is ToolResultMessage => message.role === "toolResult",
  );
  assert.ok(toolResult !== undefined);
  assert.equal(toolResult.toolCallId, "c1");
  assert.equal(contentText(toolResult), "ok");

  const agentEnd = seen.find(({ event }) => event.type === "agent_end")?.event;
  assert.ok(agentEnd !== undefined && agentEnd.type === "agent_end");
  assert.equal(agentEnd.messages.length, 1);
  assert.equal(contentText(agentEnd.messages[0] as { content: unknown }), "[done] built");
  await session.dispose();
});

test("an open question tool call gets an error result when the turn ends", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    turns: [
      {
        updates: [
          {
            sessionUpdate: "tool_call",
            toolCallId: "q1",
            name: "ask_question",
            title: "Ask the user",
            rawInput: { question: "Which format?" },
          },
          { sessionUpdate: "tool_call_update", toolCallId: "q1", status: "pending" },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Which format?" },
          },
        ],
      },
    ],
  });
  const session = await openSession(t, env);
  const seen = watch(session);

  await session.prompt("go");

  const agentEnd = seen.find(({ event }) => event.type === "agent_end")?.event;
  assert.ok(agentEnd !== undefined && agentEnd.type === "agent_end");
  assert.equal(agentEnd.messages.length, 1);
  assert.equal(contentText(agentEnd.messages[0] as { content: unknown }), "Which format?");

  const results = session.messages.filter(
    (message): message is ToolResultMessage =>
      message.role === "toolResult" && message.toolCallId === "q1",
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]?.isError, true);
  assert.match(contentText(results[0] as ToolResultMessage), /no result/i);
  assert.equal(session.state.pendingToolCalls.size, 0);
  const toolEnds = seen.filter(
    ({ event }) => event.type === "tool_execution_end" && event.toolCallId === "q1",
  );
  assert.equal(toolEnds.length, 1);
  await session.dispose();
});

test("the saved transcript matches the live session messages", { timeout: 10_000 }, async (t) => {
  const env = await createEnv(t, toolTurnScenario());
  const session = await openSession(t, env);
  await session.prompt("go");

  const file = session.sessionFile;
  assert.ok(file !== undefined);
  const reader = new TranscriptFileReader();
  const transcript = await reader.read(file);
  assert.equal(transcript.kind, "messages");
  if (transcript.kind !== "messages") return;

  const summarize = (messages: readonly unknown[]) =>
    messages.map((message) => {
      const record = message as { role?: string; content?: unknown; toolCallId?: unknown };
      const content = Array.isArray(record.content) ? record.content : [];
      const toolCalls = content
        .map((block) =>
          typeof block === "object" && block !== null
            ? (block as { type?: unknown; id?: unknown; name?: unknown })
            : undefined,
        )
        .filter(
          (block): block is { type?: unknown; id?: unknown; name?: unknown } =>
            block?.type === "toolCall",
        )
        .map((block) => ({ id: block.id, name: block.name }));
      return {
        role: record.role,
        text: contentText(message),
        toolCalls: record.role === "assistant" ? toolCalls : [],
        toolCallId: record.role === "toolResult" ? record.toolCallId : undefined,
      };
    });
  assert.equal(transcript.messages.length, session.messages.length);
  assert.deepEqual(summarize(transcript.messages), summarize(session.messages));
  await session.dispose();
});

test("a reopened session resumes the same ACP conversation without repeating history", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    sessionId: "s-1",
    turns: [
      {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "first reply" },
          },
        ],
      },
      {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "second reply" },
          },
        ],
      },
    ],
  });
  const first = await openSession(t, env);
  await first.prompt("one");
  const sessionFile = first.sessionFile;
  assert.ok(sessionFile !== undefined);
  await first.dispose();

  const reopened = track(
    t,
    await reopenAcpSession(configFor(env), {
      cwd: env.workspace,
      model: "m1",
      sessionFile,
    }),
  );
  assert.equal(reopened.sessionId, "s-1");
  assert.equal(reopened.sessionFile, sessionFile);
  await reopened.prompt("next");

  assert.deepEqual(
    reopened.messages.map((message) => ({
      role: message.role,
      text: contentText(message),
    })),
    [
      { role: "user", text: "one" },
      { role: "assistant", text: "first reply" },
      { role: "user", text: "next" },
      { role: "assistant", text: "second reply" },
    ],
  );

  const entries = await env.log();
  const pids = logPids(entries);
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  const secondMessages = serverMessages(entries, pids[1]);
  const methods = secondMessages.map((message) => message.method);
  assert.ok(methods.includes("session/resume"));
  assert.ok(!methods.includes("session/new"));
  assert.ok(!methods.includes("session/load"));
  const resume = requestsFor(secondMessages, "session/resume")[0];
  assert.ok(resume !== undefined);
  const resumeParams = resume.params as Record<string, unknown> | undefined;
  assert.equal(resumeParams?.sessionId, "s-1");
  const allMessages = serverMessages(entries);
  assert.equal(requestsFor(allMessages, "session/new").length, 1);
  assert.equal(requestsFor(allMessages, "session/load").length, 0);
  await reopened.dispose();
});

test("a refused resume rejects the reopen and leaves no process", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    sessionId: "s-1",
    resumeErrors: ["gone"],
    turns: [
      {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "saved" },
          },
        ],
      },
    ],
  });
  const first = await openSession(t, env);
  await first.prompt("one");
  const sessionFile = first.sessionFile;
  assert.ok(sessionFile !== undefined);
  await first.dispose();

  await assert.rejects(
    reopenAcpSession(configFor(env), { cwd: env.workspace, model: "m1", sessionFile }),
    (error: unknown) => error instanceof Error && error.message.includes("gone"),
  );
  await waitForAllDead(env);
  const entries = await env.log();
  const pids = logPids(entries);
  assert.equal(pids.length, 2);
  const secondMessages = serverMessages(entries, pids[1]);
  assert.ok(secondMessages.some((message) => message.method === "session/resume"));
  assert.ok(!secondMessages.some((message) => message.method === "session/new"));
  assert.equal(requestsFor(serverMessages(entries), "session/new").length, 1);
});

test("a crash during a turn fails it once and the next prompt resumes the conversation", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    sessionId: "s-1",
    turns: [
      {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial" },
          },
        ],
        crashAfterChunk: { after: 1, code: 3, stderr: "boom" },
      },
      {
        updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two" } }],
      },
    ],
  });
  const session = await openSession(t, env);
  const seen = watch(session);

  await session.prompt("one");
  const agentEndsAfterCrash = seen.filter(({ event }) => event.type === "agent_end");
  assert.equal(agentEndsAfterCrash.length, 1);
  const crashed = agentEndsAfterCrash[0]?.event;
  assert.ok(crashed !== undefined && crashed.type === "agent_end");
  assert.equal(crashed.messages.length, 1);
  const failed = crashed.messages[0] as AssistantMessage;
  assert.equal(failed.stopReason, "error");
  assert.ok(typeof failed.errorMessage === "string" && failed.errorMessage.length > 0);
  assert.match(failed.errorMessage ?? "", /exit code 3/);
  assert.equal(seen.filter(({ event }) => event.type === "agent_settled").length, 1);

  await session.prompt("two");
  assert.ok(
    assistantTexts(session.messages).some((text) => text === "two"),
    "the resumed turn did not deliver its reply",
  );
  const entries = await env.log();
  const pids = logPids(entries);
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  const secondMessages = serverMessages(entries, pids[1]);
  const methods = secondMessages.map((message) => message.method);
  assert.ok(methods.includes("session/resume"));
  assert.ok(!methods.includes("session/new"));
  const resume = requestsFor(secondMessages, "session/resume")[0];
  assert.ok(resume !== undefined);
  const resumeParams = resume.params as Record<string, unknown> | undefined;
  assert.equal(resumeParams?.sessionId, "s-1");
  const prompt = requestsFor(secondMessages, "session/prompt")[0];
  assert.ok(prompt !== undefined);
  const promptParams = prompt.params as { prompt?: { text?: string }[] } | undefined;
  assert.equal(promptParams?.prompt?.[0]?.text, "two");
  assert.equal(requestsFor(serverMessages(entries), "session/new").length, 1);
  await session.dispose();
});

test("aborting a turn stops it while keeping a cooperative session usable", {
  timeout: 10_000,
}, async (t) => {
  const cooperativeEnv = await createEnv(t, {
    turns: [
      { holdUntilCancel: true },
      {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "second" },
          },
        ],
      },
    ],
  });
  const cooperative = await openSession(t, cooperativeEnv);
  const cooperativeEvents = watch(cooperative);
  let acceptedResolve!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptedResolve = resolve;
  });
  const firstPrompt = cooperative.prompt("one", {
    preflightResult: () => {
      acceptedResolve();
    },
  });
  await accepted;
  await cooperative.abort();
  await firstPrompt;
  const abortedAssistant = lastAssistant(cooperative);
  assert.ok(abortedAssistant !== undefined);
  assert.equal(abortedAssistant.stopReason, "aborted");
  assert.equal(cooperativeEvents.filter(({ event }) => event.type === "agent_end").length, 1);
  assert.equal(contentText(abortedAssistant), "");

  const cooperativeEntries = await cooperativeEnv.log();
  assert.equal(requestsFor(serverMessages(cooperativeEntries), "session/cancel").length, 1);
  const cooperativePidsBefore = logPids(cooperativeEntries);
  assert.equal(cooperativePidsBefore.length, 1);
  await cooperative.prompt("again");
  assert.equal(contentText(lastAssistant(cooperative) as AssistantMessage), "second");
  const afterSecond = await cooperativeEnv.log();
  assert.deepEqual(logPids(afterSecond), cooperativePidsBefore);
  assert.equal(requestsFor(serverMessages(afterSecond), "session/prompt").length, 2);
  await cooperative.dispose();

  const stubbornEnv = await createEnv(t, {
    ignoreCancel: true,
    turns: [{ holdUntilCancel: true }],
  });
  const stubborn = await openSession(t, stubbornEnv);
  watch(stubborn);
  let stubbornAcceptedResolve!: () => void;
  const stubbornAccepted = new Promise<void>((resolve) => {
    stubbornAcceptedResolve = resolve;
  });
  const stubbornPrompt = stubborn.prompt("one", {
    preflightResult: () => {
      stubbornAcceptedResolve();
    },
  });
  await stubbornAccepted;
  const startedAt = performance.now();
  await stubborn.abort();
  const elapsed = performance.now() - startedAt;
  await stubbornPrompt;
  assert.ok(elapsed < 2500, `abort took ${elapsed} ms`);
  assert.equal(lastAssistant(stubborn)?.stopReason, "aborted");
  await waitForAllDead(stubbornEnv);
  await stubborn.dispose();
});

test("disposing resolves only after the process has exited within its grace", {
  timeout: 10_000,
}, async (t) => {
  const exitingEnv = await createEnv(t, { exitOnStdinCloseMs: 300 });
  const exiting = await openSession(t, exitingEnv);
  const exitingPid = logPids(await exitingEnv.log())[0];
  assert.ok(exitingPid !== undefined);
  await exiting.dispose();
  assert.equal(pidAlive(exitingPid), false);
  await exiting.dispose();

  const stubbornEnv = await createEnv(t, { ignoreStdinClose: true });
  const stubborn = await openSession(t, stubbornEnv);
  const stubbornPid = logPids(await stubbornEnv.log())[0];
  assert.ok(stubbornPid !== undefined);
  const startedAt = performance.now();
  await stubborn.dispose(500);
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed < 1500, `dispose took ${elapsed} ms`);
  assert.equal(pidAlive(stubbornPid), false);
});

test("incoming permission and unknown requests are answered without hanging the turn", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {});
  await env.setScenario({
    turns: [
      {
        incomingRequests: [
          {
            method: "session/request_permission",
            params: {
              sessionId: "s-1",
              toolCall: {
                toolCallId: "c1",
                title: "Run command",
                kind: "execute",
                status: "pending",
              },
              options: [
                { optionId: "r", name: "Reject", kind: "reject_once" },
                { optionId: "a", name: "Allow once", kind: "allow_once" },
              ],
            },
          },
          {
            method: "fs/read_text_file",
            params: { sessionId: "s-1", path: path.join(env.workspace, "note.txt") },
          },
        ],
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "done" },
          },
        ],
      },
    ],
  });
  const session = await openSession(t, env);

  await session.prompt("go");
  assert.equal(contentText(lastAssistant(session) as AssistantMessage), "done");

  const messages = serverMessages(await env.log());
  const permissionReply = messages.find((message) => {
    const result = message.result;
    return typeof result === "object" && result !== null && "outcome" in result;
  });
  assert.deepEqual(permissionReply?.result, {
    outcome: { outcome: "selected", optionId: "a" },
  });
  const unknownReply = messages.find((message) => message.error?.code === -32601);
  assert.ok(unknownReply !== undefined);
  assert.equal(unknownReply.error?.code, -32601);
  await session.dispose();
});

test("changing the model and thinking level reuses the process and rejects an unknown model", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, { models: ["m1", "m2"], turns: [] });
  const session = await openSession(t, env);
  assert.equal(session.model?.id, "m1");

  await session.setModel(modelFor("m2"));
  assert.equal(session.model?.id, "m2");
  await session.setThinkingLevel("low");
  await assert.rejects(
    session.setModel(modelFor("nope")),
    (error: unknown) => error instanceof Error && error.message.includes("nope"),
  );
  assert.equal(session.model?.id, "m2");

  const entries = await env.log();
  assert.equal(entries.filter((entry) => entry.kind === "start").length, 1);
  const messages = serverMessages(entries);
  assert.deepEqual(
    requestsFor(messages, "session/set_model").map(
      (message) => (message.params as Record<string, unknown>).modelId,
    ),
    ["m1", "m2", "nope"],
  );
  const configOptions = requestsFor(messages, "session/set_config_option");
  assert.deepEqual(
    configOptions.map((message) => ({
      configId: (message.params as Record<string, unknown>).configId,
      value: (message.params as Record<string, unknown>).value,
    })),
    [{ configId: "thought_level", value: "low" }],
  );
  await session.dispose();
});

test("a mid-turn custom message resolves without reaching the server", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {});
  const releaseFile = path.join(env.workspace, "release");
  await env.setScenario({ turns: [{ holdUntilFile: releaseFile }] });
  const session = await openSession(t, env);
  let acceptedResolve!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptedResolve = resolve;
  });
  const prompt = session.prompt("busy", {
    preflightResult: () => {
      acceptedResolve();
    },
  });
  await accepted;
  await waitFor(
    async () => serverMessages(await env.log()),
    (messages) => messages.some((message) => message.method === "session/prompt"),
    "the prompt request",
  );
  const before = serverMessages(await env.log()).length;

  await session.sendCustomMessage(
    { customType: "notice", content: "steer", display: false },
    { deliverAs: "steer" },
  );
  await sleep(50);
  assert.equal(serverMessages(await env.log()).length, before);

  await writeFile(releaseFile, "go");
  await prompt;
  await session.dispose();
});

test("injecting a prompt while assistant text streams closes that message before the injected user message and starts a fresh reply", {
  timeout: 10_000,
}, async (t) => {
  const chunkTurn = (text: string) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
  const env = await createEnv(t, {
    turns: [
      { updates: [chunkTurn("part 1")], holdUntilNextPrompt: true },
      { updates: [chunkTurn("part 2")] },
    ],
  });
  const session = await openSession(t, env);
  const seen = watch(session);
  const prompt = session.prompt("start");
  await waitFor(
    () => contentText(session.state.streamingMessage),
    (text) => text.includes("part 1"),
    "the first streamed reply",
  );

  const accepted = session.injectPrompt?.("steer now");
  assert.equal(accepted, true);
  await prompt;

  const describe = (captured: CapturedEvent): string => {
    const { event } = captured;
    if (event.type === "message_start" || event.type === "message_end") {
      return `${event.type}:${event.message.role}:${contentText(event.message)}`;
    }
    return event.type;
  };
  const sequence = seen.map(describe);
  const endOfPart1 = sequence.indexOf("message_end:assistant:part 1");
  const startOfUser = sequence.indexOf("message_start:user:steer now");
  const endOfUser = sequence.indexOf("message_end:user:steer now");
  const startOfPart2 = sequence.findIndex(
    (entry, index) => index > endOfUser && entry.startsWith("message_start:assistant"),
  );
  const endOfPart2 = sequence.indexOf("message_end:assistant:part 2");
  assert.ok(endOfPart1 >= 0, sequence.join(" | "));
  assert.ok(startOfUser > endOfPart1, sequence.join(" | "));
  assert.ok(endOfUser > startOfUser, sequence.join(" | "));
  assert.ok(startOfPart2 > endOfUser, sequence.join(" | "));
  assert.ok(endOfPart2 > startOfPart2, sequence.join(" | "));
  const agentEnd = seen.findLast(({ event }) => event.type === "agent_end");
  assert.ok(agentEnd !== undefined && agentEnd.event.type === "agent_end");
  const finalText = agentEnd.event.messages.map((message) => contentText(message)).join("");
  assert.equal(finalText, "part 2");
  assert.equal(assistantTexts(session.messages).includes("part 1part 2"), false);
  await session.dispose();
});

test("a thinking chunk after a refused inject does not wipe out the pre-inject reply fallback", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    turns: [
      {
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "original reply" },
          },
        ],
        holdUntilNextPrompt: true,
        refuseConcurrentPrompt: true,
        onNextPromptUpdates: [
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "thinking", thinking: "final thought only" },
          },
        ],
      },
    ],
  });
  const session = await openSession(t, env);
  const seen = watch(session);
  const prompt = session.prompt("start");
  await waitFor(
    () => contentText(session.state.streamingMessage),
    (text) => text.includes("original reply"),
    "the pre-inject reply",
  );

  let refused = false;
  const accepted = session.injectPrompt?.("steer now", {
    onRefused: () => {
      refused = true;
    },
  });
  assert.equal(accepted, true);
  await prompt;
  assert.equal(refused, true);
  const agentEnd = seen.findLast(({ event }) => event.type === "agent_end");
  assert.ok(agentEnd !== undefined && agentEnd.event.type === "agent_end");
  const finalText = agentEnd.event.messages.map((message) => contentText(message)).join("");
  assert.equal(finalText, "original reply");
  await session.dispose();
});

test("a process exit between turns emits nothing and the next prompt resumes it", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    sessionId: "s-1",
    turns: [
      {
        updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" } }],
      },
      {
        updates: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "next" } },
        ],
      },
    ],
  });
  const session = await openSession(t, env);
  const seen = watch(session);
  await session.prompt("first");
  assert.equal(contentText(lastAssistant(session) as AssistantMessage), "one");
  const firstPid = logPids(await env.log())[0];
  assert.ok(firstPid !== undefined);
  seen.length = 0;

  process.kill(firstPid, "SIGKILL");
  await waitFor(
    () => pidAlive(firstPid),
    (alive) => !alive,
    "the killed server process",
  );
  await sleep(100);
  assert.deepEqual(seen, []);

  await session.prompt("again");
  assert.equal(contentText(lastAssistant(session) as AssistantMessage), "next");
  const entries = await env.log();
  const pids = logPids(entries);
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  const secondMessages = serverMessages(entries, pids[1]);
  const methods = secondMessages.map((message) => message.method);
  assert.ok(methods.includes("session/resume"));
  assert.ok(!methods.includes("session/new"));
  assert.ok(!methods.includes("session/load"));
  const resume = requestsFor(secondMessages, "session/resume")[0];
  assert.ok(resume !== undefined);
  const resumeParams = resume.params as Record<string, unknown> | undefined;
  assert.equal(resumeParams?.sessionId, "s-1");
  assert.equal(requestsFor(serverMessages(entries), "session/new").length, 1);
  await session.dispose();
});

const waitForStdinClose = async (env: AcpEnv, pid: number): Promise<void> => {
  await waitFor(
    async () =>
      (await env.log()).filter((entry) => entry.kind === "stdin-close" && entry.pid === pid),
    (entries) => entries.length > 0,
    `stdin close for process ${pid}`,
  );
};

test("dispose resolves within grace when a grandchild keeps inherited stdio open", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {});
  const holderPidFile = path.join(env.workspace, ".holder.pid");
  t.after(async () => {
    try {
      const pid = Number((await readFile(holderPidFile, "utf8")).trim());
      if (Number.isFinite(pid) && pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      // The holder may never have been spawned or may already be gone.
    }
  });
  await env.setScenario({ holdStdioMs: 2000, holderPidFile });
  const session = await openSession(t, env);
  const serverPid = logPids(await env.log())[0];
  assert.ok(serverPid !== undefined);

  const started = performance.now();
  await session.dispose(300);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 900, `dispose took ${elapsed} ms`);
  assert.equal(pidAlive(serverPid), false);
});

test("setModel waits for a force-aborted client to close before spawning another process", {
  timeout: 15_000,
}, async (t) => {
  const env = await createEnv(t, {
    models: ["m1", "m2"],
    ignoreCancel: true,
    ignoreStdinClose: true,
    turns: [{ holdUntilCancel: true }],
  });
  const session = await openSession(t, env);
  let acceptedResolve!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptedResolve = resolve;
  });
  const prompt = session.prompt("go", {
    preflightResult: () => {
      acceptedResolve();
    },
  });
  await accepted;
  await waitFor(
    async () => serverMessages(await env.log()),
    (messages) => messages.some((message) => message.method === "session/prompt"),
    "the prompt request",
  );
  const firstPid = logPids(await env.log())[0];
  assert.ok(firstPid !== undefined);

  const aborted = session.abort();
  await waitForStdinClose(env, firstPid);
  assert.equal(pidAlive(firstPid), true);

  await session.setModel(modelFor("m2"));
  assert.equal(session.model?.id, "m2");
  assert.equal(pidAlive(firstPid), false);
  const pids = logPids(await env.log());
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);

  await aborted;
  await prompt;
  await session.dispose(200);
});

test("dispose waits for an in-flight forced close and escalates its grace", {
  timeout: 15_000,
}, async (t) => {
  const env = await createEnv(t, {
    ignoreCancel: true,
    ignoreStdinClose: true,
    turns: [{ holdUntilCancel: true }],
  });
  const session = await openSession(t, env);
  let acceptedResolve!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptedResolve = resolve;
  });
  const prompt = session.prompt("go", {
    preflightResult: () => {
      acceptedResolve();
    },
  });
  await accepted;
  await waitFor(
    async () => serverMessages(await env.log()),
    (messages) => messages.some((message) => message.method === "session/prompt"),
    "the prompt request",
  );
  const firstPid = logPids(await env.log())[0];
  assert.ok(firstPid !== undefined);

  const aborted = session.abort();
  await waitForStdinClose(env, firstPid);
  assert.equal(pidAlive(firstPid), true);

  const started = performance.now();
  await session.dispose(100);
  const elapsed = performance.now() - started;
  assert.equal(pidAlive(firstPid), false);
  assert.ok(elapsed < 800, `dispose took ${elapsed} ms`);

  await aborted;
  await prompt;
});

test("dispose waits for an in-flight reconnect and closes its late client with its grace", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, { ignoreStdinClose: true });
  const session = await openSession(t, env);
  const firstPid = logPids(await env.log())[0];
  assert.ok(firstPid !== undefined);
  process.kill(firstPid, "SIGKILL");
  await waitForDead(firstPid);

  const prompt = session.prompt("again");
  const rejected = prompt.then(
    () => undefined,
    (error: unknown) => error,
  );
  const started = performance.now();
  await session.dispose(300);
  const elapsed = performance.now() - started;

  const pids = await waitFor(
    async () => logPids(await env.log()),
    (value) => value.length >= 2,
    "the late process start",
  );
  const latePid = pids[1];
  assert.ok(latePid !== undefined);
  assert.equal(pidAlive(latePid), false);
  assert.ok(elapsed < 1500, `dispose took ${elapsed} ms`);
  const error = await rejected;
  assert.ok(error instanceof Error && error.message.includes("disposed"));
  await session.dispose();
});

test("a persistence failure during turn settlement still settles the turn", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {});
  const releaseFile = path.join(env.workspace, "release");
  await env.setScenario({
    turns: [
      {
        holdUntilFile: releaseFile,
        updates: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
        ],
      },
    ],
  });
  const session = await openSession(t, env);
  const seen = watch(session);
  const sessionFile = session.sessionFile;
  assert.ok(sessionFile !== undefined);
  let acceptedResolve!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptedResolve = resolve;
  });
  const prompt = session.prompt("go", {
    preflightResult: () => {
      acceptedResolve();
    },
  });
  await accepted;
  await waitFor(
    async () => serverMessages(await env.log()),
    (messages) => messages.some((message) => message.method === "session/prompt"),
    "the prompt request",
  );

  await rm(sessionFile);
  await mkdir(sessionFile);
  await writeFile(releaseFile, "go");
  await prompt;

  assert.equal(session.isStreaming, false);
  const types = seen.map(({ event }) => event.type);
  assert.ok(types.includes("agent_end"));
  assert.ok(types.includes("agent_settled"));
  const last = lastAssistant(session);
  assert.ok(last !== undefined);
  assert.equal(contentText(last), "answer");
  assert.equal(last.stopReason, "stop");
  await session.dispose(200);
});

test("a user message persistence failure rejects prompt before sending it or starting a turn", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {});
  const session = await openSession(t, env);
  const sessionFile = session.sessionFile;
  assert.ok(sessionFile !== undefined);
  // The session file is created lazily on the first message; a directory at that path makes the
  // first append fail.
  await mkdir(sessionFile);
  const seen = watch(session);
  let preflightCalls = 0;

  await assert.rejects(
    session.prompt("go", {
      preflightResult: () => {
        preflightCalls += 1;
      },
    }),
  );
  await sleep(50);
  assert.equal(preflightCalls, 0);
  assert.equal(session.isStreaming, false);
  assert.equal(seen.length, 0);
  assert.equal(session.messages.length, 0);
  const messages = serverMessages(await env.log());
  assert.equal(requestsFor(messages, "session/prompt").length, 0);
  await session.dispose(200);
});

test("a turn ending on a text message closed by a finished tool delivers finalized metadata once", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    turns: [
      {
        updates: [
          {
            sessionUpdate: "tool_call",
            toolCallId: "c1",
            name: "run_command",
            rawInput: { CommandLine: "sleep 1" },
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "s1",
            content: { type: "text", text: "Waiting" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "c1",
            status: "completed",
            content: [{ type: "text", text: "ok" }],
          },
        ],
        response: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 7,
            outputTokens: 3,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: 10,
          },
        },
      },
    ],
  });
  const session = await openSession(t, env);
  const assistantEnds: { text: string; stopReason: string; usage: unknown }[] = [];
  session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      assistantEnds.push({
        text: contentText(event.message),
        stopReason: event.message.stopReason,
        usage: structuredClone(event.message.usage),
      });
    }
  });

  await session.prompt("go");
  const waitingEnds = assistantEnds.filter((entry) => entry.text === "Waiting");
  assert.equal(waitingEnds.length, 1);
  const finalEnd = waitingEnds[0];
  assert.ok(finalEnd !== undefined);
  assert.equal(finalEnd.stopReason, "stop");
  assert.deepEqual(finalEnd.usage, {
    input: 7,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 10,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  const file = session.sessionFile;
  assert.ok(file !== undefined);
  const reader = new TranscriptFileReader();
  const transcript = await reader.read(file);
  assert.equal(transcript.kind, "messages");
  if (transcript.kind !== "messages") return;
  const saved = [...transcript.messages]
    .reverse()
    .find((message): message is AssistantMessage => message.role === "assistant");
  assert.ok(saved !== undefined);
  assert.equal(contentText(saved), "Waiting");
  assert.deepEqual(saved.usage, finalEnd.usage);
  await session.dispose(200);
});

test("a permission request arriving after the turn settled is answered cancelled", {
  timeout: 10_000,
}, async (t) => {
  const requestId = 910;
  const env = await createEnv(t, {
    turns: [
      {
        updates: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
        ],
        lateRequest: {
          delayMs: 20,
          requestId,
          method: "session/request_permission",
          params: {
            sessionId: "s-1",
            toolCall: {
              toolCallId: "c1",
              title: "Run command",
              kind: "execute",
              status: "pending",
            },
            options: [{ optionId: "a", name: "Allow once", kind: "allow_once" }],
          },
        },
      },
    ],
  });
  const session = await openSession(t, env);
  await session.prompt("go");

  await waitFor(
    async () => {
      const reply = serverMessages(await env.log()).find(
        (message) => message.id === requestId && message.result !== undefined,
      );
      return reply?.result;
    },
    (result) => result !== undefined,
    "the late permission reply",
  );
  const reply = serverMessages(await env.log()).find(
    (message) => message.id === requestId && message.result !== undefined,
  );
  assert.deepEqual(reply?.result, { outcome: { outcome: "cancelled" } });
  await session.dispose(200);
});

test("a queued assistant entry is flushed before the next prompt appends its user message", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {});
  const releaseFile = path.join(env.workspace, "release");
  await env.setScenario({
    turns: [
      {
        holdUntilFile: releaseFile,
        updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "one" } }],
      },
      {
        updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "two" } }],
      },
    ],
  });
  const session = await openSession(t, env);
  const sessionFile = session.sessionFile;
  assert.ok(sessionFile !== undefined);
  let acceptedResolve!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptedResolve = resolve;
  });
  const first = session.prompt("first", {
    preflightResult: () => {
      acceptedResolve();
    },
  });
  await accepted;
  await waitFor(
    async () => serverMessages(await env.log()),
    (messages) => messages.some((message) => message.method === "session/prompt"),
    "the first prompt request",
  );

  const backup = `${sessionFile}.backup`;
  await rename(sessionFile, backup);
  await mkdir(sessionFile);
  await writeFile(releaseFile, "go");
  await first;

  let rejectedPreflight = 0;
  await assert.rejects(
    session.prompt("second", {
      preflightResult: () => {
        rejectedPreflight += 1;
      },
    }),
  );
  assert.equal(rejectedPreflight, 0);
  assert.equal(session.isStreaming, false);
  assert.deepEqual(
    session.messages.map((message) => `${message.role}:${contentText(message)}`),
    ["user:first", "assistant:one"],
  );
  const blockedMessages = serverMessages(await env.log());
  assert.equal(requestsFor(blockedMessages, "session/prompt").length, 1);

  await rm(sessionFile, { recursive: true, force: true });
  await rename(backup, sessionFile);
  await session.prompt("second");
  assert.equal(session.isStreaming, false);

  const reader = new TranscriptFileReader();
  const transcript = await reader.read(sessionFile);
  assert.equal(transcript.kind, "messages");
  if (transcript.kind !== "messages") return;
  assert.deepEqual(
    transcript.messages.map((message) => `${message.role}:${contentText(message)}`),
    ["user:first", "assistant:one", "user:second", "assistant:two"],
  );
  await session.dispose(200);
});

test("TranscriptView opened after a finished tool still renders the terminal stop reason", {
  timeout: 30_000,
}, async (t) => {
  ensureTheme();
  const cases = [
    {
      response: "max_tokens",
      stop: "length",
      expected: /Response was truncated before completion\./,
    },
    { response: "cancelled", stop: "aborted", expected: /Operation aborted/ },
    { response: "error", stop: "error", expected: /Error:/ },
  ] as const;
  const usage = {
    inputTokens: 7,
    outputTokens: 3,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 10,
  };
  for (const entry of cases) {
    const env = await createEnv(t, {});
    const releaseFile = path.join(env.workspace, "release");
    await env.setScenario({
      turns: [
        {
          holdUntilFile: releaseFile,
          updates: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "c1",
              name: "run_command",
              rawInput: { CommandLine: "sleep 1" },
            },
            {
              sessionUpdate: "agent_message_chunk",
              messageId: "s1",
              content: { type: "text", text: "Waiting" },
            },
            {
              sessionUpdate: "tool_call_update",
              toolCallId: "c1",
              status: "completed",
              content: [{ type: "text", text: "ok" }],
            },
          ],
          response: { stopReason: entry.response, usage },
        },
      ],
    });
    const session = await openSession(t, env);
    const waitingEnds: AssistantMessage[] = [];
    let fake: ReturnType<typeof fakeTranscripts> | undefined;
    let toolUpdatedResolve!: () => void;
    const toolUpdated = new Promise<void>((resolve) => {
      toolUpdatedResolve = resolve;
    });
    const unsubscribe = session.subscribe((event) => {
      if (
        event.type === "message_end" &&
        event.message.role === "toolResult" &&
        event.message.toolCallId === "c1"
      ) {
        toolUpdatedResolve();
      }
      if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        contentText(event.message) === "Waiting"
      ) {
        waitingEnds.push(event.message);
      }
      fake?.emit("w1", event);
    });

    const prompt = session.prompt("go");
    await toolUpdated;
    const pending = session.state.streamingMessage;
    assert.ok(pending !== undefined);
    assert.equal(contentText(pending), "Waiting");
    assert.equal(
      session.messages.some(
        (message) => message.role === "assistant" && contentText(message) === "Waiting",
      ),
      false,
    );

    fake = fakeTranscripts([member("w1")]);
    fake.setLive("w1", {
      sessionId: session.sessionId,
      messages: session.messages,
      streaming: pending,
      pendingToolCalls: session.state.pendingToolCalls,
    });
    const view = new TranscriptView({
      name: "w1",
      source: fake.source,
      tui: fakeTui(),
      paint: PLAIN,
      keybindings: expandKeys,
      settings: settingsDefaults,
    });

    await writeFile(releaseFile, "go");
    await prompt;
    assert.equal(waitingEnds.length, 1);
    const ended = waitingEnds[0];
    assert.ok(ended !== undefined);
    assert.equal(ended.stopReason, entry.stop);
    assert.deepEqual(ended.usage, {
      input: 7,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    const rendered = strip(view.render(80)).join("\n");
    assert.match(rendered, entry.expected);

    unsubscribe();
    view.dispose();
    await session.dispose(200);
  }
});

test("a custom ACP agent in prepend mode runs its command verbatim, omits antigravity metadata, and prepends the prompt once", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    turns: [
      {
        updates: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first reply" } },
        ],
      },
      {
        updates: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second reply" } },
        ],
      },
    ],
  });
  const session = await openSession(t, env, {
    config: { agent: "custom", profile: { command: env.command } },
  });
  assert.equal(session.model?.provider, "custom");
  assert.equal(session.model?.api, "custom-acp");

  await session.prompt("one");
  await session.prompt("two");

  const entries = await env.log();
  const starts = entries.filter((entry) => entry.kind === "start");
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0]?.argv, env.command.slice(2));
  assert.equal(starts[0]?.argv?.includes("acp"), false);
  assert.equal(starts[0]?.argv?.includes("--dangerously-skip-permissions"), false);

  const messages = serverMessages(entries);
  const newParams = requestsFor(messages, "session/new")[0]?.params;
  assert.ok(newParams !== undefined);
  assert.equal(Object.hasOwn(newParams, "_meta"), false);
  const promptTexts = requestsFor(messages, "session/prompt").map(
    (message) =>
      (message.params as { prompt?: { text?: string }[] } | undefined)?.prompt?.[0]?.text ?? "",
  );
  assert.equal(promptTexts.length, 2);
  assert.ok(
    promptTexts[0]?.startsWith(
      "You are a pi-swarm worker running through the Agent Client Protocol (ACP).",
    ),
  );
  assert.ok(
    promptTexts[0]?.includes("Your final reply is posted to the swarm board automatically."),
  );
  assert.ok(promptTexts[0]?.endsWith("\n\none"), promptTexts[0]);
  assert.equal(promptTexts[1], "two");

  const userTexts = session.messages
    .filter((message) => message.role === "user")
    .map((message) => contentText(message));
  assert.deepEqual(userTexts, ["one", "two"]);
  const assistants = session.messages.filter(
    (message): message is AssistantMessage => message.role === "assistant",
  );
  assert.ok(assistants.length >= 2);
  assert.equal(assistants[0]?.api, "custom-acp");
  assert.equal(assistants[0]?.provider, "custom");
  await session.dispose();
});

test("a configured thinkingConfigId drives set_config_option and an omitted one skips it", {
  timeout: 10_000,
}, async (t) => {
  const effortEnv = await createEnv(t, {
    models: ["m1", "m2"],
    levels: ["low", "medium", "high"],
    thinkingConfigId: "reasoning_effort",
  });
  const effort = await openSession(t, effortEnv, {
    thinkingLevel: "high",
    config: {
      agent: "effort",
      profile: { command: effortEnv.command, thinkingConfigId: "reasoning_effort" },
      workerThinkingLevel: "medium",
    },
  });
  await effort.setModel(modelForAgent("effort", "m2"));
  await effort.resetThinkingLevel?.();
  await effort.setThinkingLevel("low");
  const effortOptions = requestsFor(
    serverMessages(await effortEnv.log()),
    "session/set_config_option",
  );
  assert.deepEqual(
    effortOptions.map((message) => message.params),
    [
      { sessionId: "s-1", configId: "reasoning_effort", value: "high" },
      { sessionId: "s-1", configId: "reasoning_effort", value: "medium" },
      { sessionId: "s-1", configId: "reasoning_effort", value: "low" },
    ],
  );
  await effort.dispose();

  const plainEnv = await createEnv(t, {
    models: ["m1", "m2"],
    levels: ["low", "medium", "high"],
  });
  const plain = await openSession(t, plainEnv, {
    config: {
      agent: "plain",
      profile: { command: plainEnv.command },
      workerThinkingLevel: "medium",
    },
  });
  await plain.setModel(modelForAgent("plain", "m2"));
  await plain.resetThinkingLevel?.();
  assert.equal(
    requestsFor(serverMessages(await plainEnv.log()), "session/set_config_option").length,
    0,
  );
  await plain.dispose();
});

test("a resume rejected as method not found names the ACP agent and session/resume", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, {
    sessionId: "s-1",
    turns: [
      {
        updates: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "saved" } },
        ],
      },
    ],
  });
  const first = await openSession(t, env, {
    config: { agent: "custom", profile: { command: env.command } },
  });
  await first.prompt("one");
  const sessionFile = first.sessionFile;
  assert.ok(sessionFile !== undefined);
  await first.dispose();

  await env.setScenario({
    sessionId: "s-1",
    resumeError: "Method not found",
    resumeErrorCode: -32601,
    turns: [],
  });
  await assert.rejects(
    reopenAcpSession(configFor(env, { agent: "custom", profile: { command: env.command } }), {
      cwd: env.workspace,
      model: "m1",
      sessionFile,
    }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("custom") &&
      error.message.includes("session/resume"),
  );
  await waitForAllDead(env);
});

test("close(0) and dispose(0) resolve only after the child process is dead", {
  timeout: 10_000,
}, async (t) => {
  const env = await createEnv(t, { ignoreStdinClose: true });
  const session = await openSession(t, env);
  const sessionPid = logPids(await env.log())[0];
  assert.ok(sessionPid !== undefined);
  await session.dispose(0);
  assert.equal(pidAlive(sessionPid), false);

  const clientEnv = await createEnv(t, { ignoreStdinClose: true });
  const client = await AcpClient.spawn([process.execPath, FAKE_ACP], clientEnv.workspace, {
    onNotification: () => undefined,
    onRequest: () => ({ outcome: { outcome: "cancelled" } }),
    onExit: () => undefined,
  });
  await waitFor(
    async () => logPids(await clientEnv.log()),
    (pids) => pids.length > 0,
    "the direct client process start",
  );
  const clientPid = logPids(await clientEnv.log())[0];
  assert.ok(clientPid !== undefined);
  await client.close(0);
  assert.equal(pidAlive(clientPid), false);
});
