import type {
  AssistantMessage,
  StopReason,
  TextContent,
  ToolCall,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  type AgentSessionEvent,
  type AgentSessionEventListener,
  type PromptOptions,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { AcpClient, type AcpExitInfo, AcpRpcError } from "./acp-client.ts";
import type { AcpAgentProfile } from "./acp-registry.ts";
import type { WorkerModel, WorkerSession, WorkerThinkingLevel } from "./worker-session.ts";

export interface AcpSessionConfig {
  sessionDir: string;
  agent: string;
  profile: AcpAgentProfile;
  workerThinkingLevel?: WorkerThinkingLevel;
}

export interface StartAcpSessionInput {
  cwd: string;
  model: string;
  thinkingLevel?: WorkerThinkingLevel;
}

export interface ReopenAcpSessionInput extends StartAcpSessionInput {
  sessionFile: string;
}

const ACP_SESSION_ENTRY = "pi-swarm.acp";
export const ACP_SYSTEM_PROMPT = `You are a pi-swarm worker running through the Agent Client Protocol (ACP).
No swarm tools exist in this session; you cannot call swarm, post_message, read_board or swarm_wait.
Your final reply is posted to the swarm board automatically.
Start your final reply with "[done]" when finished.
In a "share" or "branch" workspace, commit your changes before that final reply.`;

/**
 * Each ACP agent owns its `provider` and `<agent>-acp` API so usage records stay consistent with
 * `agy` and distinguish token usage across different ACP CLIs.
 */
export const acpModelFor = (agent: string, id: string): WorkerModel => ({
  id,
  name: id,
  api: `${agent}-acp`,
  provider: agent,
  baseUrl: "",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 0,
  maxTokens: 0,
});

/** Thin `agy` alias kept so existing SDK callers and tests compile without churn. */
export const agyModelFor = (id: string): WorkerModel => acpModelFor("agy", id);

// agy reports no price and runs on a subscription, so every recorded cost is zero.
const zeroUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const numberOrZero = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const mapUsage = (raw: unknown): Usage => {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    input: numberOrZero(record.inputTokens),
    output: numberOrZero(record.outputTokens),
    cacheRead: numberOrZero(record.cachedReadTokens),
    cacheWrite: numberOrZero(record.cachedWriteTokens),
    reasoning: numberOrZero(record.thoughtTokens),
    totalTokens: numberOrZero(record.totalTokens),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
};

const mapStopReason = (reason: string): StopReason => {
  switch (reason) {
    case "cancelled":
    case "canceled":
    case "aborted":
      return "aborted";
    case "max_tokens":
    case "length":
      return "length";
    case "error":
      return "error";
    case "tool_use":
    case "toolUse":
      return "toolUse";
    default:
      return "stop";
  }
};

const extractSessionId = (result: unknown): string | undefined => {
  if (typeof result !== "object" || result === null) return undefined;
  const sessionId = (result as { sessionId?: unknown }).sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
};

const readAcpSessionId = (manager: SessionManager): string | undefined => {
  const entries = manager.getEntries();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== ACP_SESSION_ENTRY) continue;
    if (typeof entry.data !== "object" || entry.data === null) continue;
    const sessionId = (entry.data as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === "string" && sessionId.length > 0) return sessionId;
  }
  return undefined;
};

const cloneAssistant = (message: AssistantMessage): AssistantMessage => ({
  ...message,
  content: message.content.map((block) => ({ ...block })),
  usage: { ...message.usage, cost: { ...message.usage.cost } },
});

const chunkText = (update: Record<string, unknown>): string | undefined => {
  const content = update.content;
  if (typeof content === "string") return content;
  if (typeof content === "object" && content !== null) {
    const block = content as { text?: unknown; thinking?: unknown };
    if (typeof block.text === "string") return block.text;
    if (typeof block.thinking === "string") return block.thinking;
  }
  if (typeof update.text === "string") return update.text;
  return undefined;
};

const toolResultContent = (update: Record<string, unknown>): TextContent[] => {
  const content = update.content;
  if (Array.isArray(content)) {
    const blocks: TextContent[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        blocks.push({ type: "text", text: block });
        continue;
      }
      if (typeof block !== "object" || block === null) continue;
      const entry = block as { type?: unknown; text?: unknown };
      if (entry.type === "text" && typeof entry.text === "string") {
        blocks.push({ type: "text", text: entry.text });
      }
    }
    if (blocks.length > 0) return blocks;
  }
  const rawOutput = update.rawOutput;
  if (typeof rawOutput === "string") return [{ type: "text", text: rawOutput }];
  if (rawOutput !== undefined && rawOutput !== null) {
    try {
      return [{ type: "text", text: JSON.stringify(rawOutput) }];
    } catch {
      return [];
    }
  }
  return [];
};

const hasToolCall = (message: AssistantMessage): boolean =>
  message.content.some((block) => block.type === "toolCall");

const streamingStopReason = (message: AssistantMessage): StopReason =>
  hasToolCall(message) ? "toolUse" : "stop";

const qualifiesAsFinalText = (message: AssistantMessage): boolean => {
  const last = message.content.at(-1);
  return last !== undefined && last.type === "text" && last.text.length > 0;
};

const assistantTextOf = (message: AssistantMessage): string =>
  message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");

// One logical turn may hold several prompts open at once; usage is the sum across them, so a
// handoff `end_turn` never settles the turn while a later prompt still owes its reply.
const addUsage = (left: Usage, right: Usage): Usage => ({
  input: left.input + right.input,
  output: left.output + right.output,
  cacheRead: left.cacheRead + right.cacheRead,
  cacheWrite: left.cacheWrite + right.cacheWrite,
  reasoning: (left.reasoning ?? 0) + (right.reasoning ?? 0),
  totalTokens: left.totalTokens + right.totalTokens,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

interface OpenTool {
  toolCallId: string;
  name: string;
}

interface StreamingAssistant {
  message: AssistantMessage;
  messageId?: string;
}

interface PromptEntry {
  order: number;
  injected: boolean;
  onRefused?: () => void;
}

interface Turn {
  done: boolean;
  aborted: boolean;
  cancelSent: boolean;
  forceAbort: boolean;
  abortTimer?: ReturnType<typeof setTimeout>;
  abortWaiters: (() => void)[];
  resolvePrompt: () => void;
  openPrompts: Set<PromptEntry>;
  usage: Usage;
  nextInjectOrder: number;
  preInjectFallback?: { text: string; injectOrder: number };
}

type TurnOutcome =
  | { kind: "response"; stopReason: StopReason; usage: Usage; aborted: boolean }
  | { kind: "abort" }
  | { kind: "error"; message: string };

/**
 * One `agy acp` session as a `WorkerSession`: NDJSON JSON-RPC over stdio, Pi-shaped events,
 * usage on the turn's last assistant message, and a Pi session file in `sessionDir`.
 */
export class AcpAgentSession implements WorkerSession {
  readonly #config: AcpSessionConfig;
  readonly #input: StartAcpSessionInput | ReopenAcpSessionInput;
  readonly #manager: SessionManager;
  readonly #messages: WorkerSession["messages"] = [];
  readonly #listeners = new Set<AgentSessionEventListener>();
  readonly #pendingTools = new Map<string, OpenTool>();
  #acpSessionId: string | undefined;
  #client: AcpClient | undefined;
  #connecting: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #closingClient: AcpClient | undefined;
  #disposed = false;
  #disposePromise: Promise<void> | undefined;
  #disposeGraceMs = 2000;
  #turn: Turn | undefined;
  #isStreaming = false;
  #streaming: StreamingAssistant | undefined;
  /**
   * A text message ended by a finished tool but whose `message_end` waits for the next assistant
   * message or turn settlement, so a final turn's stopReason/usage reaches subscribers in that
   * message's one end event.
   */
  #pendingEnd: AssistantMessage | undefined;
  #persistQueue: WorkerSession["messages"] = [];
  #idleWaiters: (() => void)[] = [];
  #model: WorkerModel;
  #currentLevel: WorkerThinkingLevel | undefined;
  /** One-shot prepend for the first prompt on a newly created standard ACP session. */
  #prependSystemPrompt: boolean;

  constructor(
    config: AcpSessionConfig,
    input: StartAcpSessionInput | ReopenAcpSessionInput,
    mode: "new" | "reopen",
  ) {
    this.#config = config;
    this.#input = input;
    this.#model = acpModelFor(config.agent, input.model);
    this.#currentLevel = input.thinkingLevel;
    this.#prependSystemPrompt =
      mode === "new" && (config.profile.systemPromptMode ?? "prepend") === "prepend";
    if (mode === "new") {
      this.#manager = SessionManager.create(input.cwd, config.sessionDir);
    } else {
      const sessionFile = (input as ReopenAcpSessionInput).sessionFile;
      this.#manager = SessionManager.open(sessionFile, config.sessionDir, input.cwd);
      const stored = readAcpSessionId(this.#manager);
      if (stored === undefined) {
        throw new Error(`session file has no ${ACP_SESSION_ENTRY} session id: ${sessionFile}`);
      }
      this.#acpSessionId = stored;
      this.#messages.push(...this.#manager.buildSessionContext().messages);
    }
  }

  async open(): Promise<void> {
    await this.#ensureConnected();
  }

  get messages(): WorkerSession["messages"] {
    return this.#messages;
  }

  get model(): WorkerSession["model"] {
    return this.#model;
  }

  get sessionId(): string {
    return this.#acpSessionId ?? "";
  }

  get sessionFile(): string | undefined {
    return this.#manager.getSessionFile();
  }

  get isStreaming(): boolean {
    return this.#isStreaming;
  }

  get state(): WorkerSession["state"] {
    const streaming = this.#streaming?.message ?? this.#pendingEnd;
    return {
      streamingMessage: streaming === undefined ? undefined : cloneAssistant(streaming),
      pendingToolCalls: new Set(this.#pendingTools.keys()),
    };
  }

  subscribe(listener: AgentSessionEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async prompt(text: string, options?: PromptOptions): Promise<void> {
    this.#assertOpen();
    if (this.#turn !== undefined || this.#isStreaming) {
      throw new Error("an ACP turn is already running");
    }
    await this.#ensureConnected();
    this.#assertOpen();
    if (this.#turn !== undefined || this.#isStreaming) {
      throw new Error("an ACP turn is already running");
    }
    const client = this.#client;
    if (client === undefined) throw new Error("the ACP session is not connected");

    const userMessage: UserMessage = {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    };
    // Flush earlier turns' queued entries before this user message, then persist the user message
    // before sending the prompt or mutating turn state: either failure rejects prompt cleanly
    // without a sent request, a stuck turn, or an unmatched agent_start, and never reorders entries.
    this.#flushPersisted(true);
    this.#manager.appendMessage(userMessage as Parameters<SessionManager["appendMessage"]>[0]);

    let resolvePrompt: () => void = () => undefined;
    const promptDone = new Promise<void>((resolve) => {
      resolvePrompt = resolve;
    });
    const firstEntry: PromptEntry = { order: 0, injected: false };
    const turn: Turn = {
      done: false,
      aborted: false,
      cancelSent: false,
      forceAbort: false,
      abortWaiters: [],
      resolvePrompt,
      openPrompts: new Set([firstEntry]),
      usage: zeroUsage(),
      nextInjectOrder: 0,
    };
    // Acceptance is signaled after the request is written, not when the answer arrives: the
    // runtime waits for preflightResult before `swarm(add)` returns, while agy answers only at
    // turn end. After acceptance, failures settle the turn as one error assistant message and
    // never reject the prompt, so one failure reaches the runtime by one path.
    // A newly created standard ACP session gets the system prompt prepended to its first prompt
    // wire text only; the persisted transcript keeps the caller's text, and the one-shot flag
    // clears only once `session/prompt` has actually been written.
    const wireText = this.#prependSystemPrompt ? `${ACP_SYSTEM_PROMPT}\n\n${text}` : text;
    const responsePromise = client.request("session/prompt", {
      sessionId: this.#acpSessionId,
      prompt: [{ type: "text", text: wireText }],
    });
    this.#prependSystemPrompt = false;
    // Attach both outcomes before any later step can throw (listeners or preflightResult), so a
    // rejected response is never left unhandled.
    responsePromise.then(
      (result) => {
        this.#onPromptResponse(turn, firstEntry, result);
      },
      (error: unknown) => {
        this.#onPromptFailure(turn, firstEntry, error);
      },
    );
    this.#turn = turn;
    this.#isStreaming = true;
    this.#emit({ type: "agent_start" });
    this.#messages.push(userMessage);
    this.#emit({ type: "message_start", message: userMessage });
    this.#emit({ type: "message_end", message: userMessage });
    options?.preflightResult?.("started");
    await promptDone;
  }

  injectPrompt(text: string, options?: { onRefused?: () => void }): boolean {
    const turn = this.#turn;
    if (turn === undefined || turn.done || turn.aborted || turn.forceAbort || this.#disposed) {
      return false;
    }
    const client = this.#client;
    if (client === undefined || client.exited) return false;
    // Write before closing the streaming message or queueing the user message: a synchronous
    // write failure must leave the transcript untouched so the caller can re-queue the batch.
    let responsePromise: Promise<unknown>;
    try {
      responsePromise = client.request("session/prompt", {
        sessionId: this.#acpSessionId,
        prompt: [{ type: "text", text }],
      });
    } catch {
      return false;
    }
    const order = ++turn.nextInjectOrder;
    const entry: PromptEntry = { order, injected: true, onRefused: options?.onRefused };
    turn.openPrompts.add(entry);
    // Attach directly, with no async hop, so a refusal in the same stdout chunk as the
    // earlier prompt's response runs before that response can settle the turn.
    responsePromise.then(
      (result) => {
        this.#onPromptResponse(turn, entry, result);
      },
      (error: unknown) => {
        this.#onPromptFailure(turn, entry, error);
      },
    );
    // Close the in-progress assistant message without touching open tool calls: an injected
    // user message inside it would interleave the transcript and merge two replies into one.
    if (this.#streaming !== undefined) {
      const closed = this.#finishStreaming(
        streamingStopReason(this.#streaming.message),
        zeroUsage(),
      );
      if (qualifiesAsFinalText(closed)) {
        turn.preInjectFallback = { text: assistantTextOf(closed), injectOrder: order };
      }
    } else if (this.#pendingEnd !== undefined) {
      const closed = this.#endPending("stop", zeroUsage());
      if (qualifiesAsFinalText(closed)) {
        turn.preInjectFallback = { text: assistantTextOf(closed), injectOrder: order };
      }
    }
    const userMessage: UserMessage = {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    };
    this.#messages.push(userMessage);
    this.#persistQueue.push(userMessage);
    this.#emit({ type: "message_start", message: userMessage });
    this.#emit({ type: "message_end", message: userMessage });
    return true;
  }

  /**
   * Mid-turn delivery goes through `injectPrompt`, which can report a synchronous refusal;
   * a board notice here has no turn to steer, so it stays a no-op.
   */
  sendCustomMessage(
    _message: Parameters<WorkerSession["sendCustomMessage"]>[0],
    _options?: Parameters<WorkerSession["sendCustomMessage"]>[1],
  ): Promise<void> {
    return Promise.resolve();
  }

  async abort(): Promise<void> {
    // Cooperative abort keeps the process for the runtime's next turn; after 1 s the process is
    // closed and the turn settles as aborted.
    const turn = this.#turn;
    if (turn === undefined || turn.done) return;
    if (!turn.cancelSent) {
      turn.aborted = true;
      turn.cancelSent = true;
      this.#client?.notify("session/cancel", { sessionId: this.#acpSessionId });
      turn.abortTimer = setTimeout(() => {
        void this.#forceAbort(turn);
      }, 1000);
    }
    await new Promise<void>((resolve) => {
      if (turn.done) resolve();
      else turn.abortWaiters.push(resolve);
    });
  }

  waitForIdle(): Promise<void> {
    if (!this.#isStreaming) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#idleWaiters.push(resolve);
    });
  }

  async setModel(model: WorkerModel): Promise<void> {
    this.#assertOpen();
    await this.#ensureConnected();
    const client = this.#client;
    if (client === undefined) throw new Error("the ACP session is not connected");
    await client.request("session/set_model", {
      sessionId: this.#acpSessionId,
      modelId: model.id,
    });
    this.#model = model;
    // The previous reference's explicit level does not carry to the new model; a reconnect must
    // reapply only a level set for the new reference or the configured default.
    this.#currentLevel = undefined;
  }

  /** Reapplies `workerThinkingLevel` after a model switch; an unsupported level is ignored. */
  async resetThinkingLevel(): Promise<void> {
    this.#assertOpen();
    const thinkingConfigId = this.#config.profile.thinkingConfigId;
    // A profile without a thinking config option cannot receive a level: skip silently.
    if (thinkingConfigId === undefined || this.#config.workerThinkingLevel === undefined) return;
    await this.#ensureConnected();
    const client = this.#client;
    if (client === undefined) throw new Error("the ACP session is not connected");
    try {
      await client.request("session/set_config_option", {
        sessionId: this.#acpSessionId,
        configId: thinkingConfigId,
        value: this.#config.workerThinkingLevel,
      });
    } catch (error) {
      // The shared default may name a level this model does not offer.
      if (!(error instanceof AcpRpcError)) throw error;
    }
  }

  async setThinkingLevel(level: WorkerThinkingLevel): Promise<void> {
    this.#assertOpen();
    const thinkingConfigId = this.#config.profile.thinkingConfigId;
    if (thinkingConfigId === undefined) return;
    await this.#ensureConnected();
    const client = this.#client;
    if (client === undefined) throw new Error("the ACP session is not connected");
    await client.request("session/set_config_option", {
      sessionId: this.#acpSessionId,
      configId: thinkingConfigId,
      value: level,
    });
    this.#currentLevel = level;
  }

  /** Idempotent: closes stdin, waits for exit within graceMs, and resolves only after exit. */
  dispose(graceMs = 2000): Promise<void> {
    if (this.#disposePromise !== undefined) {
      if (graceMs < this.#disposeGraceMs) {
        this.#disposeGraceMs = graceMs;
        this.#tightenClose(graceMs);
      }
      return this.#disposePromise;
    }
    this.#disposed = true;
    this.#disposeGraceMs = graceMs;
    const turn = this.#turn;
    if (turn !== undefined && !turn.done) {
      turn.forceAbort = true;
      if (turn.abortTimer !== undefined) {
        clearTimeout(turn.abortTimer);
        turn.abortTimer = undefined;
      }
    }
    const connecting = this.#connecting;
    this.#disposePromise = (async () => {
      // Close an active client first so a connect awaiting its request settles; a client spawned
      // after dispose sees #disposed and closes with this grace in #connect.
      if (this.#client !== undefined) {
        await this.#closeClient(this.#client, this.#disposeGraceMs);
      } else if (this.#closing !== undefined) {
        await this.#tightenAndAwaitClose();
      }
      if (connecting !== undefined) await connecting.catch(() => undefined);
      if (this.#client !== undefined) {
        await this.#closeClient(this.#client, this.#disposeGraceMs);
      } else if (this.#closing !== undefined) {
        await this.#tightenAndAwaitClose();
      }
      if (turn !== undefined && !turn.done) this.#settleTurn(turn, { kind: "abort" });
    })();
    return this.#disposePromise;
  }

  #assertOpen(): void {
    if (this.#disposed) throw new Error("the ACP session is disposed");
  }

  #closeClient(client: AcpClient, graceMs: number): Promise<void> {
    if (this.#client === client) this.#client = undefined;
    if (this.#closing !== undefined && this.#closingClient === client) {
      // A tighter grace pulls the in-flight close's kill deadline in; the close promise itself
      // stays the same and remains awaited by every caller.
      void client.close(graceMs);
      return this.#closing;
    }
    this.#closingClient = client;
    const closing = client
      .close(graceMs)
      .catch(() => undefined)
      .finally(() => {
        if (this.#closing === closing) {
          this.#closing = undefined;
          this.#closingClient = undefined;
        }
      });
    this.#closing = closing;
    return closing;
  }

  #tightenClose(graceMs: number): void {
    const client = this.#closingClient;
    if (client !== undefined) void client.close(graceMs);
  }

  #tightenAndAwaitClose(): Promise<void> {
    const closing = this.#closing;
    if (closing === undefined) return Promise.resolve();
    this.#tightenClose(this.#disposeGraceMs);
    return closing;
  }

  #ensureConnected(): Promise<void> {
    if (this.#disposed) return Promise.reject(new Error("the ACP session is disposed"));
    if (this.#client !== undefined && !this.#client.exited) return Promise.resolve();
    if (this.#connecting !== undefined) return this.#connecting;
    let tracked: Promise<void>;
    tracked = (async () => {
      // A client still exiting from a forced abort must finish closing before a new process is
      // started for the same session.
      if (this.#closing !== undefined) await this.#closing;
      if (this.#disposed) throw new Error("the ACP session is disposed");
      await this.#connect();
    })().finally(() => {
      if (this.#connecting === tracked) this.#connecting = undefined;
    });
    this.#connecting = tracked;
    return tracked;
  }

  async #connect(): Promise<void> {
    const { profile } = this.#config;
    // Profile-driven command and protocol behavior: standard ACP servers reject or ignore
    // Antigravity-specific metadata and thought_level, so only `antigravity-meta` profiles send
    // `_meta` and only profiles with `thinkingConfigId` send config options.
    const command = [...profile.command];
    const thinkingConfigId = profile.thinkingConfigId;
    const holder: { client?: AcpClient } = {};
    const spawned = await AcpClient.spawn(command, this.#input.cwd, {
      onNotification: (method, params) => {
        this.#onNotification(method, params);
      },
      onRequest: (method, params) => this.#onRequest(method, params),
      onExit: (info) => {
        if (holder.client !== undefined) this.#onClientExit(holder.client, info);
      },
    });
    holder.client = spawned;
    if (this.#disposed) {
      await this.#closeClient(spawned, this.#disposeGraceMs);
      throw new Error("the ACP session is disposed");
    }
    this.#client = spawned;
    try {
      await spawned.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      // Reopen and crash recovery resume the stored ACP session: session/load would replay its
      // history into the transcript a second time, and a failed resume is an error rather than a
      // new session, which would continue without the context the next instruction relies on.
      if (this.#acpSessionId === undefined) {
        const params: Record<string, unknown> = {
          cwd: this.#input.cwd,
          mcpServers: [],
          ...((profile.systemPromptMode ?? "prepend") === "antigravity-meta"
            ? { _meta: { antigravity: { systemPrompt: { append: ACP_SYSTEM_PROMPT } } } }
            : {}),
        };
        const result = await spawned.request("session/new", params);
        const sessionId = extractSessionId(result);
        if (sessionId === undefined) throw new Error("the ACP server returned no session id");
        this.#acpSessionId = sessionId;
        this.#manager.appendCustomEntry(ACP_SESSION_ENTRY, { sessionId });
      } else {
        try {
          await spawned.request("session/resume", {
            sessionId: this.#acpSessionId,
            cwd: this.#input.cwd,
            mcpServers: [],
          });
        } catch (error) {
          if (error instanceof AcpRpcError && error.code === -32601) {
            throw new Error(
              `ACP agent "${this.#config.agent}" does not support session/resume: ${error.message}`,
              { cause: error },
            );
          }
          throw error;
        }
      }
      await spawned.request("session/set_model", {
        sessionId: this.#acpSessionId,
        modelId: this.#model.id,
      });
      if (this.#currentLevel !== undefined) {
        if (thinkingConfigId !== undefined) {
          await spawned.request("session/set_config_option", {
            sessionId: this.#acpSessionId,
            configId: thinkingConfigId,
            value: this.#currentLevel,
          });
        }
      } else if (this.#config.workerThinkingLevel !== undefined && thinkingConfigId !== undefined) {
        try {
          await spawned.request("session/set_config_option", {
            sessionId: this.#acpSessionId,
            configId: thinkingConfigId,
            value: this.#config.workerThinkingLevel,
          });
        } catch (error) {
          // The shared default may name a level this model does not offer; only an explicit
          // level or model is an open error.
          if (!(error instanceof AcpRpcError)) throw error;
        }
      }
    } catch (error) {
      if (this.#client === spawned) this.#client = undefined;
      await this.#closeClient(spawned, this.#disposed ? this.#disposeGraceMs : 2000).catch(
        () => undefined,
      );
      throw error;
    }
  }

  #onNotification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    if (typeof params !== "object" || params === null) return;
    const record = params as { sessionId?: unknown; update?: unknown };
    if (
      typeof record.sessionId === "string" &&
      this.#acpSessionId !== undefined &&
      record.sessionId !== this.#acpSessionId
    ) {
      return;
    }
    const update = record.update;
    if (typeof update !== "object" || update === null) return;
    const updateRecord = update as Record<string, unknown>;
    switch (updateRecord.sessionUpdate) {
      case "agent_message_chunk":
        this.#onChunk(updateRecord, "text");
        break;
      case "agent_thought_chunk":
        this.#onChunk(updateRecord, "thinking");
        break;
      case "tool_call":
        this.#onToolCall(updateRecord);
        break;
      case "tool_call_update":
        this.#onToolUpdate(updateRecord);
        break;
      default:
        break;
    }
  }

  async #onRequest(method: string, params: unknown): Promise<unknown> {
    // Pi workers already run an unrestricted shell, so select an allow option (allow_always,
    // else allow_once); an unanswered permission request would hang the turn. After the turn is
    // cancelled or when no allow option exists, answer cancelled.
    if (method === "session/request_permission") {
      const turn = this.#turn;
      if (turn === undefined || turn.done || turn.aborted || turn.forceAbort) {
        return { outcome: { outcome: "cancelled" } };
      }
      const record =
        typeof params === "object" && params !== null ? (params as { options?: unknown }) : {};
      const options = Array.isArray(record.options) ? record.options : [];
      let allowAlways: string | undefined;
      let allowOnce: string | undefined;
      for (const option of options) {
        if (typeof option !== "object" || option === null) continue;
        const entry = option as { kind?: unknown; optionId?: unknown };
        if (typeof entry.optionId !== "string") continue;
        if (entry.kind === "allow_always" && allowAlways === undefined) {
          allowAlways = entry.optionId;
        } else if (entry.kind === "allow_once" && allowOnce === undefined) {
          allowOnce = entry.optionId;
        }
      }
      const chosen = allowAlways ?? allowOnce;
      if (chosen === undefined) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: chosen } };
    }
    throw new AcpRpcError(-32601, `Method not found: ${method}`);
  }

  #onClientExit(client: AcpClient, info: AcpExitInfo): void {
    if (this.#client !== client) return;
    this.#client = undefined;
    const turn = this.#turn;
    if (turn === undefined || turn.done || turn.forceAbort) return;
    if (turn.aborted) {
      this.#settleTurn(turn, { kind: "abort" });
      return;
    }
    this.#settleTurn(turn, { kind: "error", message: client.exitMessage(info) });
  }

  #onPromptResponse(turn: Turn, entry: PromptEntry, result: unknown): void {
    if (turn.done || turn.forceAbort) return;
    if (!turn.openPrompts.delete(entry)) return;
    const record =
      typeof result === "object" && result !== null
        ? (result as { stopReason?: unknown; usage?: unknown })
        : {};
    const rawReason = typeof record.stopReason === "string" ? record.stopReason : "end_turn";
    const stopReason = mapStopReason(rawReason);
    turn.usage = addUsage(turn.usage, mapUsage(record.usage));
    // An injected prompt that resolves supersedes text closed before it; an earlier prompt's
    // handoff must not clear a later refused prompt's preserved fallback.
    if (
      entry.injected &&
      turn.preInjectFallback !== undefined &&
      entry.order >= turn.preInjectFallback.injectOrder
    ) {
      turn.preInjectFallback = undefined;
    }
    if (turn.openPrompts.size > 0) return;
    this.#settleTurn(turn, {
      kind: "response",
      stopReason,
      usage: turn.usage,
      aborted: stopReason === "aborted" || turn.aborted,
    });
  }

  #onPromptFailure(turn: Turn, entry: PromptEntry, error: unknown): void {
    if (turn.done) return;
    if (turn.forceAbort) return;
    if (!turn.openPrompts.delete(entry)) return;
    if (turn.aborted) {
      this.#settleTurn(turn, { kind: "abort" });
      return;
    }
    // A refusal while an earlier prompt is still open is not a turn failure: report it
    // synchronously so the caller re-queues now, before a later line settles the turn.
    if (entry.injected && error instanceof AcpRpcError && turn.openPrompts.size > 0) {
      entry.onRefused?.();
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.#settleTurn(turn, {
      kind: "error",
      message: message.length > 0 ? message : "the ACP turn failed",
    });
  }

  async #forceAbort(turn: Turn): Promise<void> {
    if (turn.done || this.#turn !== turn) return;
    turn.forceAbort = true;
    const client = this.#client;
    if (client !== undefined) {
      await this.#closeClient(client, 500);
    } else if (this.#closing !== undefined) {
      await this.#closing;
    }
    if (!turn.done && this.#turn === turn) this.#settleTurn(turn, { kind: "abort" });
  }

  #settleTurn(turn: Turn, outcome: TurnOutcome): void {
    if (turn.done) return;
    turn.done = true;
    turn.openPrompts.clear();
    if (turn.abortTimer !== undefined) {
      clearTimeout(turn.abortTimer);
      turn.abortTimer = undefined;
    }
    const finalStop: StopReason =
      outcome.kind === "error"
        ? "error"
        : outcome.kind === "abort"
          ? "aborted"
          : outcome.stopReason;
    const finalUsage = outcome.kind === "response" ? outcome.usage : zeroUsage();
    const errorMessage = outcome.kind === "error" ? outcome.message : undefined;
    const aborted =
      outcome.kind === "abort" ||
      (outcome.kind === "response" && (outcome.aborted || finalStop === "aborted"));
    let finalMessage: AssistantMessage | undefined;

    const streaming = this.#streaming;
    if (streaming !== undefined) {
      if (outcome.kind === "response") {
        if (qualifiesAsFinalText(streaming.message)) {
          finalMessage = this.#finishStreaming(finalStop, finalUsage, errorMessage);
        } else {
          this.#finishStreaming(streamingStopReason(streaming.message), zeroUsage());
        }
      } else {
        finalMessage = this.#finishStreaming(finalStop, finalUsage, errorMessage);
      }
    } else if (this.#pendingEnd !== undefined) {
      const pending = this.#pendingEnd;
      if (outcome.kind === "response") {
        if (qualifiesAsFinalText(pending)) {
          finalMessage = this.#endPending(finalStop, finalUsage, errorMessage);
        } else {
          this.#flushPendingEnd();
        }
      } else {
        finalMessage = this.#endPending(finalStop, finalUsage, errorMessage);
      }
    }
    this.#closeOpenTools();
    // A refused inject leaves the text closed before it as the turn's reply: emit it as a new
    // final message rather than rewriting the closed one already in the transcript.
    if (
      finalMessage === undefined &&
      outcome.kind === "response" &&
      turn.preInjectFallback !== undefined
    ) {
      finalMessage = this.#appendTextAssistant(turn.preInjectFallback.text, finalStop, finalUsage);
    }
    if (finalMessage === undefined) {
      finalMessage =
        outcome.kind === "error"
          ? this.#appendEmptyAssistant(finalStop, finalUsage, errorMessage)
          : this.#appendEmptyAssistant(finalStop, finalUsage);
    }
    this.#flushPersisted();
    // agent_end carries only the turn's last assistant message: it alone holds the turn's usage,
    // so listing the earlier messages would record empty usage entries. The runtime starts the
    // next turn from agent_settled, which must see isStreaming false.
    this.#emit({ type: "agent_end", messages: [finalMessage], willRetry: false });
    this.#isStreaming = false;
    this.#streaming = undefined;
    if (this.#turn === turn) this.#turn = undefined;
    this.#emit({ type: "agent_settled", aborted });
    turn.resolvePrompt();
    for (const resolve of turn.abortWaiters.splice(0)) resolve();
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }

  #flushPersisted(rethrowOnFailure = false): void {
    while (this.#persistQueue.length > 0) {
      const message = this.#persistQueue[0];
      if (message === undefined) break;
      try {
        this.#manager.appendMessage(message as Parameters<SessionManager["appendMessage"]>[0]);
      } catch (error) {
        // A persistence failure must not abort turn settlement; stop here so earlier persisted
        // entries are not replayed on a later flush and the rest remain queued.
        if (rethrowOnFailure) throw error;
        return;
      }
      this.#persistQueue.shift();
    }
  }

  #flushPendingEnd(): void {
    if (this.#pendingEnd === undefined) return;
    this.#endPending("stop", zeroUsage());
  }

  #endPending(stopReason: StopReason, usage: Usage, errorMessage?: string): AssistantMessage {
    const message = this.#pendingEnd;
    if (message === undefined) throw new Error("no assistant message is pending its end");
    this.#pendingEnd = undefined;
    message.stopReason = stopReason;
    message.usage = usage;
    if (errorMessage !== undefined) message.errorMessage = errorMessage;
    this.#messages.push(message);
    this.#persistQueue.push(message);
    this.#emit({ type: "message_end", message });
    return message;
  }

  #newAssistantMessage(): AssistantMessage {
    return {
      role: "assistant",
      content: [],
      api: this.#model.api,
      provider: this.#model.provider,
      model: this.#model.id,
      usage: zeroUsage(),
      stopReason: "stop",
      timestamp: Date.now(),
    };
  }

  #deferStreamingEnd(): void {
    const streaming = this.#streaming;
    if (streaming === undefined) return;
    this.#streaming = undefined;
    this.#pendingEnd = streaming.message;
  }

  #finishStreaming(stopReason: StopReason, usage: Usage, errorMessage?: string): AssistantMessage {
    const streaming = this.#streaming;
    if (streaming === undefined) throw new Error("no assistant message is streaming");
    this.#streaming = undefined;
    const message = streaming.message;
    message.stopReason = stopReason;
    message.usage = usage;
    if (errorMessage !== undefined) message.errorMessage = errorMessage;
    this.#messages.push(message);
    this.#persistQueue.push(message);
    this.#emit({ type: "message_end", message });
    return message;
  }

  #appendTextAssistant(text: string, stopReason: StopReason, usage: Usage): AssistantMessage {
    const message = this.#newAssistantMessage();
    if (text.length > 0) message.content.push({ type: "text", text });
    message.stopReason = stopReason;
    message.usage = usage;
    this.#emit({ type: "message_start", message: cloneAssistant(message) });
    this.#messages.push(message);
    this.#persistQueue.push(message);
    this.#emit({ type: "message_end", message });
    return message;
  }

  #appendEmptyAssistant(
    stopReason: StopReason,
    usage: Usage,
    errorMessage?: string,
  ): AssistantMessage {
    const message = this.#newAssistantMessage();
    message.stopReason = stopReason;
    message.usage = usage;
    if (errorMessage !== undefined) message.errorMessage = errorMessage;
    this.#emit({ type: "message_start", message: cloneAssistant(message) });
    this.#messages.push(message);
    this.#persistQueue.push(message);
    this.#emit({ type: "message_end", message });
    return message;
  }

  #onChunk(update: Record<string, unknown>, kind: "text" | "thinking"): void {
    const turn = this.#turn;
    if (turn === undefined || turn.done) return;
    const text = chunkText(update);
    if (text === undefined || text.length === 0) return;
    // Newer text supersedes text closed before an inject, so it is no longer the fallback;
    // thinking-only chunks must not clear it because they do not qualify as final text.
    if (kind === "text") turn.preInjectFallback = undefined;
    // A finished tool already ended the previous text message for content; close its deferred end
    // event before the next assistant message starts.
    this.#flushPendingEnd();
    const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
    const streaming = this.#streaming;
    if (
      streaming !== undefined &&
      messageId !== undefined &&
      streaming.messageId !== undefined &&
      streaming.messageId !== messageId
    ) {
      // A new messageId ends the streamed message, so text after a background command stays a
      // separate reply instead of hiding a leading `[done]` in joined text.
      this.#finishStreaming(streamingStopReason(streaming.message), zeroUsage());
    }
    if (this.#streaming === undefined) {
      const message = this.#newAssistantMessage();
      this.#streaming = { message, messageId };
      this.#emit({ type: "message_start", message: cloneAssistant(message) });
    } else if (messageId !== undefined && this.#streaming.messageId === undefined) {
      this.#streaming.messageId = messageId;
    }
    const message = this.#streaming.message;
    const lastIndex = message.content.length - 1;
    const last = message.content[lastIndex];
    let contentIndex: number;
    if (kind === "text" && last?.type === "text") {
      last.text += text;
      contentIndex = lastIndex;
    } else if (kind === "thinking" && last?.type === "thinking") {
      last.thinking += text;
      contentIndex = lastIndex;
    } else {
      if (kind === "text") message.content.push({ type: "text", text });
      else message.content.push({ type: "thinking", thinking: text });
      contentIndex = message.content.length - 1;
    }
    this.#emit({
      type: "message_update",
      message: cloneAssistant(message),
      assistantMessageEvent:
        kind === "text"
          ? { type: "text_delta", contentIndex, delta: text, partial: cloneAssistant(message) }
          : {
              type: "thinking_delta",
              contentIndex,
              delta: text,
              partial: cloneAssistant(message),
            },
    });
  }

  #onToolCall(update: Record<string, unknown>): void {
    const turn = this.#turn;
    if (turn === undefined || turn.done) return;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (toolCallId === undefined) return;
    turn.preInjectFallback = undefined;
    const name = typeof update.name === "string" ? update.name : "tool";
    const rawInput = update.rawInput;
    const args = (
      typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput) ? rawInput : {}
    ) as ToolCall["arguments"];
    // A tool_call ends the assistant message being streamed and becomes a toolCall block in it.
    const toolCall: ToolCall = { type: "toolCall", id: toolCallId, name, arguments: args };
    this.#flushPendingEnd();
    const streaming = this.#streaming;
    if (streaming !== undefined) {
      this.#streaming = undefined;
      const message = streaming.message;
      message.content.push(toolCall);
      message.stopReason = "toolUse";
      message.usage = zeroUsage();
      this.#messages.push(message);
      this.#persistQueue.push(message);
      this.#emit({ type: "message_end", message });
    } else {
      const message = this.#newAssistantMessage();
      message.content.push(toolCall);
      message.stopReason = "toolUse";
      this.#emit({ type: "message_start", message: cloneAssistant(message) });
      this.#messages.push(message);
      this.#persistQueue.push(message);
      this.#emit({ type: "message_end", message });
    }
    this.#pendingTools.set(toolCallId, { toolCallId, name });
    this.#emit({
      type: "tool_execution_start",
      toolCallId,
      toolName: name,
      args,
    });
  }

  #onToolUpdate(update: Record<string, unknown>): void {
    const turn = this.#turn;
    if (turn === undefined || turn.done) return;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (toolCallId === undefined) return;
    const tool = this.#pendingTools.get(toolCallId);
    if (tool === undefined) return;
    const status = typeof update.status === "string" ? update.status : undefined;
    if (status !== "completed" && status !== "failed") return;
    if (this.#streaming !== undefined) {
      // A finished tool ends the streamed message so later text starts another one, but its
      // message_end waits for the next assistant message or turn settlement so a final turn's
      // stopReason and usage are delivered in that one event.
      this.#deferStreamingEnd();
    }
    this.#pendingTools.delete(toolCallId);
    const isError = status === "failed";
    const content = toolResultContent(update);
    this.#emit({
      type: "tool_execution_end",
      toolCallId,
      toolName: tool.name,
      result: { content, details: {} },
      isError,
    });
    const message: ToolResultMessage = {
      role: "toolResult",
      toolCallId,
      toolName: tool.name,
      content,
      details: {},
      isError,
      timestamp: Date.now(),
    };
    this.#emit({ type: "message_start", message });
    this.#messages.push(message);
    this.#persistQueue.push(message);
    this.#emit({ type: "message_end", message });
  }

  #closeOpenTools(): void {
    for (const [toolCallId, tool] of [...this.#pendingTools]) {
      this.#pendingTools.delete(toolCallId);
      const content: TextContent[] = [
        {
          type: "text",
          text: `The ${tool.name} call has no result because the turn ended before it finished.`,
        },
      ];
      this.#emit({
        type: "tool_execution_end",
        toolCallId,
        toolName: tool.name,
        result: { content, details: {} },
        isError: true,
      });
      const message: ToolResultMessage = {
        role: "toolResult",
        toolCallId,
        toolName: tool.name,
        content,
        details: {},
        isError: true,
        timestamp: Date.now(),
      };
      this.#emit({ type: "message_start", message });
      this.#messages.push(message);
      this.#persistQueue.push(message);
      this.#emit({ type: "message_end", message });
    }
  }

  #emit(event: AgentSessionEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A display listener must not break the session's own event flow.
      }
    }
  }
}

export async function startAcpSession(
  config: AcpSessionConfig,
  input: StartAcpSessionInput,
): Promise<AcpAgentSession> {
  const session = new AcpAgentSession(config, input, "new");
  await session.open();
  return session;
}

export async function reopenAcpSession(
  config: AcpSessionConfig,
  input: ReopenAcpSessionInput,
): Promise<AcpAgentSession> {
  const session = new AcpAgentSession(config, input, "reopen");
  await session.open();
  return session;
}
