import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  createAgentSession,
  DefaultResourceLoader,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { MemberRole } from "../board/board-store.ts";
import type { WorkspaceMode } from "../workspace/workspace-manager.ts";
import { runInWorkerSpawnContext } from "./spawn-context.ts";

const MAIN_CHANNEL = "main";

export interface SessionRequest {
  name: string;
  options: CreateAgentSessionOptions;
}

/** Creates a worker's session; the default calls the real `createAgentSession`. */
export type SessionFactory = (request: SessionRequest) => Promise<CreateAgentSessionResult>;

/** The worker-bound tools one session receives. */
export type WorkerToolFactory = (workerName: string) => ToolDefinition[];

/** The model a worker session runs on, as `ModelRuntime.getModel` returns it. */
export type WorkerModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

/**
 * The member facts a worker's role block states. A helper has to know who spawned it to report back,
 * and every worker has to know the channels it can see and the tree it may edit, none of which its
 * tools reveal.
 */
export interface WorkerPromptContext {
  name: string;
  role: MemberRole;
  channels: readonly string[];
  spawner: string | null;
  workspace: { mode: WorkspaceMode; path: string };
}

/**
 * The role block appended to every worker session's system prompt: the name the board tools post
 * as, the role it acts in, who spawned it, the channels it is subscribed to, its workspace, and the
 * one rule that keeps a worker's turn from ending silently.
 */
export function workerSystemPrompt(context: WorkerPromptContext): string {
  const { name, role, workspace } = context;
  // A member added without channels is on the default channel, which is where its posts land.
  const channels = (context.channels.length === 0 ? [MAIN_CHANNEL] : context.channels).join(", ");
  return `<swarm_worker>
You are "${name}", a ${role} in a pi-swarm. Your board tools act as "${name}".
Your spawner is "${context.spawner ?? "unknown"}"; report completion and blockers to it with post_message.
You are subscribed to channels: ${channels}.
Your workspace is "${workspace.mode}" at ${workspace.path}.
Call swarm_wait to park until a post mentions you instead of ending a turn that has no work left;
a wake arrives as a board post. Use post_message and read_board to coordinate with the swarm.
</swarm_worker>`;
}

/**
 * Settle a forked leaf. A fork inherits the source branch exactly as it stood, which can leave the
 * source's trailing assistant turn holding tool calls whose results never committed — the in-flight
 * `swarm(add, fork=...)` call is one. Every provider rejects a request whose branch ends on an
 * unanswered call, so each unresolved call gets a synthetic error result before the fork's first
 * request. Returns the ids that were settled.
 */
export const settleForkedLeaf = (manager: SessionManager): string[] => {
  const branch = manager.getBranch();
  const answered = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "toolResult") {
      answered.add(entry.message.toolCallId);
    }
  }
  const trailing = [...branch].reverse().find((entry) => entry.type === "message");
  if (trailing?.type !== "message" || trailing.message.role !== "assistant") return [];

  const settled: string[] = [];
  for (const block of trailing.message.content) {
    if (block.type !== "toolCall" || answered.has(block.id)) continue;
    const result: ToolResultMessage = {
      role: "toolResult",
      toolCallId: block.id,
      toolName: block.name,
      content: [
        { type: "text", text: `The ${block.name} call was cut off by the fork and has no result.` },
      ],
      isError: true,
      timestamp: Date.now(),
    };
    manager.appendMessage(result);
    settled.push(block.id);
  }
  return settled;
};

/**
 * How a worker session loads extensions: every extension the host would discover (`"load"`), none
 * of them (`"none"`), or only the files an allowlist names.
 */
export type WorkerExtensions = "load" | "none" | string[];

/** The `DefaultResourceLoader` extension options one `WorkerExtensions` value maps to. */
export interface WorkerExtensionLoaderOptions {
  noExtensions: boolean;
  additionalExtensionPaths?: string[];
}

/** The loader's extension options for a worker session's `workerExtensions` setting. */
export const workerExtensionLoaderOptions = (
  workerExtensions: WorkerExtensions | undefined,
): WorkerExtensionLoaderOptions => {
  // An empty allowlist is a deliberate "no extension": it must not fall back to discovery.
  if (workerExtensions === undefined || workerExtensions === "load") {
    return { noExtensions: false };
  }
  if (workerExtensions === "none" || workerExtensions.length === 0) {
    return { noExtensions: true };
  }
  // The loader keeps only these paths once `noExtensions` skips host-wide discovery.
  return { noExtensions: true, additionalExtensionPaths: [...workerExtensions] };
};

/** The runtime-wide settings every worker session this swarm opens shares. */
export interface WorkerSessionConfig {
  agentDir: string;
  modelRuntime: ModelRuntime;
  /** Where a worker's session file lives. */
  sessionDir: string;
  thinkingLevel?: ThinkingLevel;
  /**
   * `"load"` loads the host's other extensions in a worker session and relies on the spawn guard to
   * exclude `pi-swarm`; `"none"` loads none of them; an array of paths loads exactly those files and
   * skips host-wide discovery, which keeps a globally registered control plane out of every worker.
   */
  workerExtensions?: WorkerExtensions;
  customTools?: WorkerToolFactory;
  /** Creates the session; the default calls the real `createAgentSession`. */
  createSession?: SessionFactory;
}

export interface StartWorkerSessionInput {
  cwd: string;
  model: WorkerModel;
  worker: WorkerPromptContext;
  /** The session file a forked worker continues; absent for a worker that starts its own session. */
  forkFrom?: string;
}

export interface ReopenWorkerSessionInput {
  cwd: string;
  model: WorkerModel;
  worker: WorkerPromptContext;
  /** The session file the member's conversation was persisted to. */
  sessionFile: string;
}

/**
 * The session file a new worker writes to: its own, or the fork of `forkFrom` with its trailing
 * leaf settled before the first request.
 */
const sessionManagerFor = (sessionDir: string, input: StartWorkerSessionInput): SessionManager => {
  if (input.forkFrom === undefined) return SessionManager.create(input.cwd, sessionDir);
  const forked = SessionManager.forkFrom(input.forkFrom, input.cwd, sessionDir);
  settleForkedLeaf(forked);
  return forked;
};

const createWorkerSession = async (
  config: WorkerSessionConfig,
  input: { cwd: string; model: WorkerModel; worker: WorkerPromptContext },
  sessionManager: SessionManager,
): Promise<AgentSession> => {
  const settingsManager = SettingsManager.create(input.cwd, config.agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: config.agentDir,
    settingsManager,
    ...workerExtensionLoaderOptions(config.workerExtensions),
    appendSystemPromptOverride: (base) => [...base, workerSystemPrompt(input.worker)],
  });
  const options: CreateAgentSessionOptions = {
    cwd: input.cwd,
    agentDir: config.agentDir,
    model: input.model,
    ...(config.thinkingLevel === undefined ? {} : { thinkingLevel: config.thinkingLevel }),
    modelRuntime: config.modelRuntime,
    resourceLoader,
    sessionManager,
    settingsManager,
    customTools: config.customTools?.(input.worker.name) ?? [],
  };
  // Loading the loader and creating the session are what re-enters this package in a worker's own
  // cwd; both run inside the guard so the package's factory can short-circuit there.
  const result = await runInWorkerSpawnContext(async () => {
    await resourceLoader.reload();
    const create = config.createSession ?? ((request) => createAgentSession(request.options));
    return create({ name: input.worker.name, options });
  });
  return result.session;
};

/** Open the session a worker starts on: a fresh session file, or the fork of `forkFrom`. */
export const startWorkerSession = (
  config: WorkerSessionConfig,
  input: StartWorkerSessionInput,
): Promise<AgentSession> =>
  createWorkerSession(config, input, sessionManagerFor(config.sessionDir, input));

/** Reopen the session a stopped member persisted, so its conversation continues where it stopped. */
export const reopenWorkerSession = (
  config: WorkerSessionConfig,
  input: ReopenWorkerSessionInput,
): Promise<AgentSession> =>
  createWorkerSession(
    config,
    input,
    SessionManager.open(input.sessionFile, config.sessionDir, input.cwd),
  );
