import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

interface Turn {
  updates?: unknown[];
  response?: { stopReason?: string; usage?: Record<string, number> };
  promptError?: string;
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

interface Scenario {
  sessionId?: string;
  models?: string[];
  levels?: string[];
  thinkingConfigId?: string;
  turns?: Turn[];
  resumeError?: string;
  resumeErrorCode?: number;
  resumeErrors?: (string | null)[];
  ignoreCancel?: boolean;
  cancelHoldFile?: string;
  exitOnStdinCloseMs?: number;
  recordCloseCwd?: boolean;
  ignoreStdinClose?: boolean;
  holdStdioMs?: number;
  holderPidFile?: string;
}

const rawArgs = process.argv.slice(2);
const argFor = (flag: string): string | undefined => {
  const index = rawArgs.indexOf(flag);
  return index >= 0 ? rawArgs[index + 1] : undefined;
};
const cwd = process.cwd();
const scenarioPath = argFor("--scenario") ?? path.join(cwd, ".fake-acp-scenario.json");
const logPath = argFor("--log") ?? path.join(cwd, ".fake-acp.log");
const scenario: Scenario = existsSync(scenarioPath)
  ? (JSON.parse(readFileSync(scenarioPath, "utf8")) as Scenario)
  : {};
const models = scenario.models ?? ["m1"];
const levels = scenario.levels ?? ["low", "medium", "high"];
const thinkingConfigId = scenario.thinkingConfigId ?? "thought_level";
const sessionId = scenario.sessionId ?? "s-1";

const log = (entry: Record<string, unknown>): void => {
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};

const loggedMessages = (): Record<string, unknown>[] =>
  existsSync(logPath)
    ? readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.kind === "message")
        .map((entry) => entry.message as Record<string, unknown>)
    : [];

const countMethod = (method: string): number =>
  loggedMessages().filter((message) => message.method === method).length;

const send = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const defaultUsage = (): Record<string, number> => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 0,
  totalTokens: 0,
});

const affectedState = (): Record<string, unknown> => ({
  sessionId,
  models: {
    availableModels: models.map((modelId) => ({ modelId, name: modelId })),
    currentModelId: models[0],
  },
  configOptions: [],
});

log({ kind: "start", pid: process.pid, argv: process.argv.slice(2), cwd });

if (scenario.ignoreStdinClose) {
  setInterval(() => undefined, 1_000_000);
}

const pendingServerRequests = new Map<number, (message: Record<string, unknown>) => void>();
let nextServerRequestId = 900;

interface OpenPrompt {
  id: unknown;
  turn: Turn;
  responded: boolean;
  nextPrompt: () => void;
  nextPromptPromise: Promise<void>;
  done: () => void;
  donePromise: Promise<void>;
  cancelWaiters: (() => void)[];
}

const openPrompts = new Set<OpenPrompt>();

const respond = (id: unknown, result: unknown): void => {
  send({ jsonrpc: "2.0", id, result });
};

const respondError = (id: unknown, code: number, message: string): void => {
  send({ jsonrpc: "2.0", id, error: { code, message } });
};

const sendUpdate = (item: unknown): void => {
  const record = item as Record<string, unknown> | undefined;
  const update =
    record !== undefined && typeof record === "object" && "update" in record ? record.update : item;
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
};

const runPrompt = async (id: unknown, promptIndex: number): Promise<void> => {
  const turn = scenario.turns?.[promptIndex] ?? {};
  let wakeNextPrompt: () => void = () => undefined;
  const nextPromptPromise = new Promise<void>((resolve) => {
    wakeNextPrompt = resolve;
  });
  let finishDone: () => void = () => undefined;
  const donePromise = new Promise<void>((resolve) => {
    finishDone = resolve;
  });
  const ctx: OpenPrompt = {
    id,
    turn,
    responded: false,
    nextPrompt: wakeNextPrompt,
    nextPromptPromise,
    done: finishDone,
    donePromise,
    cancelWaiters: [],
  };
  openPrompts.add(ctx);
  const cancelled = new Promise<void>((resolve) => {
    ctx.cancelWaiters.push(resolve);
  });
  try {
    const updates = turn.updates ?? [];
    for (let index = 0; index < updates.length; index += 1) {
      if (ctx.responded) return;
      const item = updates[index] as Record<string, unknown> | undefined;
      const delayMs =
        item !== undefined && typeof item === "object" && "delayMs" in item
          ? Number(item.delayMs)
          : 0;
      if (delayMs > 0) await sleep(delayMs);
      sendUpdate(item);
      if (turn.crashAfterChunk !== undefined && index + 1 >= turn.crashAfterChunk.after) {
        if (turn.crashAfterChunk.stderr !== undefined) {
          process.stderr.write(turn.crashAfterChunk.stderr);
        }
        await sleep(20);
        process.exit(turn.crashAfterChunk.code);
      }
    }
    if (turn.incomingRequests !== undefined && turn.incomingRequests.length > 0) {
      await Promise.all(
        turn.incomingRequests.map((request) => {
          const requestId = nextServerRequestId;
          nextServerRequestId += 1;
          return new Promise<void>((resolve) => {
            pendingServerRequests.set(requestId, () => {
              resolve();
            });
            send({ jsonrpc: "2.0", id: requestId, method: request.method, params: request.params });
          });
        }),
      );
    }
    if (ctx.responded) return;
    if (turn.holdUntilNextPrompt === true) {
      await ctx.nextPromptPromise;
      for (const item of turn.onNextPromptUpdates ?? []) {
        if (ctx.responded) return;
        sendUpdate(item);
      }
    } else if (turn.refuseConcurrentAndEndSameChunk === true) {
      await ctx.nextPromptPromise;
    } else if (turn.holdUntilFile !== undefined) {
      while (!existsSync(turn.holdUntilFile) && !ctx.responded) await sleep(10);
    }
    if (ctx.responded) return;
    if (turn.holdUntilCancel === true) {
      await cancelled;
      return;
    }
    if (ctx.responded) return;
    ctx.responded = true;
    if (turn.promptError !== undefined) {
      respondError(id, -32603, turn.promptError);
      return;
    }
    const response = turn.response ?? {};
    respond(id, {
      stopReason: response.stopReason ?? "end_turn",
      usage: response.usage ?? defaultUsage(),
    });
    if (turn.lateRequest !== undefined) {
      const late = turn.lateRequest;
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: late.requestId,
          method: late.method,
          ...(late.params === undefined ? {} : { params: late.params }),
        });
      }, late.delayMs);
    }
  } finally {
    openPrompts.delete(ctx);
    ctx.done();
  }
};

const wakePrompt = (ctx: OpenPrompt): void => {
  ctx.nextPrompt();
  for (const resolve of ctx.cancelWaiters.splice(0)) resolve();
};

const handle = async (message: Record<string, unknown>): Promise<void> => {
  log({ kind: "message", pid: process.pid, message });
  if (message.id !== undefined && message.method === undefined) {
    const waiter = pendingServerRequests.get(Number(message.id));
    if (waiter !== undefined) {
      pendingServerRequests.delete(Number(message.id));
      waiter(message);
    }
    return;
  }
  const method = message.method;
  if (typeof method !== "string") return;
  const id = message.id;
  const params = (message.params ?? {}) as Record<string, unknown>;
  if (method === "initialize") {
    respond(id, {
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: { name: "fake-acp", version: "1.0" },
    });
    return;
  }
  if (method === "session/new") {
    respond(id, affectedState());
    return;
  }
  if (method === "session/resume") {
    const resumeIndex = countMethod("session/resume") - 1;
    const configured = scenario.resumeErrors?.[resumeIndex] ?? scenario.resumeError;
    if (configured !== undefined && configured !== null) {
      respondError(id, scenario.resumeErrorCode ?? -32002, configured);
      return;
    }
    respond(id, {
      ...affectedState(),
      sessionId: typeof params.sessionId === "string" ? params.sessionId : sessionId,
    });
    return;
  }
  if (method === "session/set_model") {
    const modelId = params.modelId;
    if (typeof modelId !== "string" || !models.includes(modelId)) {
      respondError(id, -32602, `Unknown model ID: ${String(modelId)}`);
      return;
    }
    respond(id, {});
    return;
  }
  if (method === "session/set_config_option") {
    if (params.configId !== thinkingConfigId) {
      respondError(id, -32602, `Unknown config option: ${String(params.configId)}`);
      return;
    }
    const value = params.value;
    if (typeof value !== "string" || !levels.includes(value)) {
      respondError(id, -32602, `Thinking level "${String(value)}" is not offered`);
      return;
    }
    respond(id, { configOptions: [] });
    return;
  }
  if (method === "session/prompt") {
    // The log survives a stopped worker's process restart, so prompt indexes stay aligned
    // with the scenario turns across processes.
    const promptIndex = countMethod("session/prompt") - 1;
    const existing = [...openPrompts].filter((ctx) => !ctx.responded);
    const sameChunk = existing.find((ctx) => ctx.turn.refuseConcurrentAndEndSameChunk === true);
    if (sameChunk !== undefined) {
      const response = sameChunk.turn.response ?? {};
      const errorLine = JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "busy" },
      });
      const responseLine = JSON.stringify({
        jsonrpc: "2.0",
        id: sameChunk.id,
        result: {
          stopReason: response.stopReason ?? "end_turn",
          usage: response.usage ?? defaultUsage(),
        },
      });
      sameChunk.responded = true;
      // One write carries the refusal before the earlier prompt's response, so the client
      // settles the refusal while the earlier prompt is still open.
      process.stdout.write(`${errorLine}\n${responseLine}\n`);
      wakePrompt(sameChunk);
      return;
    }
    if (existing.some((ctx) => ctx.turn.refuseConcurrentPrompt === true)) {
      respondError(id, -32000, "busy");
      for (const ctx of existing) {
        if (ctx.turn.holdUntilNextPrompt === true) ctx.nextPrompt();
      }
      return;
    }
    const handingOff = existing.filter((ctx) => ctx.turn.holdUntilNextPrompt === true);
    for (const ctx of handingOff) ctx.nextPrompt();
    if (handingOff.length > 0) {
      await Promise.all(handingOff.map((ctx) => ctx.donePromise));
    }
    void runPrompt(id, promptIndex);
    return;
  }
  if (method === "session/cancel") {
    if (scenario.ignoreCancel === true) return;
    const targets = [...openPrompts].filter((ctx) => !ctx.responded);
    if (scenario.cancelHoldFile !== undefined) {
      const holdFile = scenario.cancelHoldFile;
      void (async () => {
        while (!existsSync(holdFile)) await sleep(10);
        for (const ctx of targets) {
          if (ctx.responded) continue;
          ctx.responded = true;
          respond(ctx.id, { stopReason: "cancelled", usage: defaultUsage() });
          wakePrompt(ctx);
        }
      })();
      return;
    }
    for (const ctx of targets) {
      ctx.responded = true;
      respond(ctx.id, { stopReason: "cancelled", usage: defaultUsage() });
      wakePrompt(ctx);
    }
    return;
  }
  if (id !== undefined) respondError(id, -32601, `Method not found: ${method}`);
};

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const text = line.trim();
  if (text.length === 0) return;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return;
  }
  void handle(message);
});
lines.on("close", () => {
  log({ kind: "stdin-close", pid: process.pid });
  if (scenario.holdStdioMs !== undefined) {
    const holder = spawn(
      process.execPath,
      ["-e", `setTimeout(() => process.exit(0), ${scenario.holdStdioMs})`],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    if (scenario.holderPidFile !== undefined && holder.pid !== undefined) {
      writeFileSync(scenario.holderPidFile, String(holder.pid));
    }
    holder.unref();
  }
  if (scenario.ignoreStdinClose === true) return;
  setTimeout(() => {
    if (scenario.recordCloseCwd === true) {
      log({ kind: "close", pid: process.pid, cwdExists: existsSync(cwd) });
    }
    process.exit(0);
  }, scenario.exitOnStdinCloseMs ?? 0);
});
