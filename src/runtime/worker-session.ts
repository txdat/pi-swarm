import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  createAgentSession,
  DefaultResourceLoader,
  type ModelRuntime,
  type ResourceLoader,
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
a wake arrives as a board post. A wake shows you the post that reached you as "#<seq> <member> in <channel>: <text>", so pass that #seq as the since cursor to read_board when you read the board, and do not read a post a wake already showed you.
Use post_message and read_board to coordinate with the swarm.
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

/** Everything one base loader is built from: the key it discovers for, and how it loads extensions. */
export interface BaseResourceLoaderInput {
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
  extensionOptions: WorkerExtensionLoaderOptions;
}

/**
 * Builds one base loader: the object that scans the disk for a `(cwd, agentDir)`. It is a seam so a
 * test can count the loads and reloads one swarm costs, and the default is the real loader.
 */
export type BaseResourceLoaderFactory = (input: BaseResourceLoaderInput) => ResourceLoader;

/** The base loader every worker session defaults to: the SDK's own `DefaultResourceLoader`. */
export const defaultBaseResourceLoader: BaseResourceLoaderFactory = (input) =>
  new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: input.agentDir,
    settingsManager: input.settingsManager,
    ...input.extensionOptions,
  });

/**
 * One worker's view of a base loader. Every discovery result — extensions, skills, prompts, themes,
 * context files, the base system prompt — comes from the loader it wraps, and only the role block a
 * worker states about itself is its own, so two workers can share one disk scan without either
 * one's name reaching the other's prompt.
 *
 * `reload()` and `extendResources()` are delegated, which is safe for a shared base because these
 * workers load no extensions: `extendResources` is only reached through an extension's
 * `resources_discover` handler (`extendResourcesFromExtensions` in the SDK's `agent-session`), and
 * with the extension list empty there is no handler to emit one. A session's own `reload()` still
 * reaches the shared base, which is what makes a worker-initiated reload re-read the disk for the
 * key rather than serve a stale scan.
 */
class WorkerResourceLoader implements ResourceLoader {
  readonly #base: ResourceLoader;
  /** The role block this worker appends to the shared base prompt. */
  readonly #role: string;

  constructor(base: ResourceLoader, role: string) {
    this.#base = base;
    this.#role = role;
  }

  getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
    return this.#base.getExtensions();
  }

  getSkills(): ReturnType<ResourceLoader["getSkills"]> {
    return this.#base.getSkills();
  }

  getPrompts(): ReturnType<ResourceLoader["getPrompts"]> {
    return this.#base.getPrompts();
  }

  getThemes(): ReturnType<ResourceLoader["getThemes"]> {
    return this.#base.getThemes();
  }

  getAgentsFiles(): ReturnType<ResourceLoader["getAgentsFiles"]> {
    return this.#base.getAgentsFiles();
  }

  getSystemPrompt(): string | undefined {
    return this.#base.getSystemPrompt();
  }

  getSystemPromptSource(): ReturnType<ResourceLoader["getSystemPromptSource"]> {
    return this.#base.getSystemPromptSource();
  }

  /** The shared base entries, then this worker's own role block. */
  getAppendSystemPrompt(): string[] {
    return [...this.#base.getAppendSystemPrompt(), this.#role];
  }

  getAppendSystemPromptSources(): ReturnType<ResourceLoader["getAppendSystemPromptSources"]> {
    return this.#base.getAppendSystemPromptSources();
  }

  extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
    this.#base.extendResources(paths);
  }

  reload(options?: Parameters<ResourceLoader["reload"]>[0]): Promise<void> {
    return this.#base.reload(options);
  }
}

/**
 * The static discovery results one swarm reuses across the workers that share a `(cwd, agentDir)`:
 * one base loader per key, loaded once and reloaded never, so a batch of `inherit` workers scans the
 * disk once instead of once per worker. It lives in one `WorkerRuntime`, which is one `SwarmSession`'s:
 * Pi's `/reload` emits `session_shutdown` and then `session_start` (`src/extension/index.ts`), and
 * `session_start` opens a new `SwarmSession` with a new runtime, so a reload starts from an empty
 * cache instead of serving the scan it meant to redo. `dispose()` and `shutdown()` clear it too, for
 * the teardown no reopen follows.
 */
export class ResourceLoaderCache {
  readonly #loaders = new Map<string, Promise<ResourceLoader>>();

  /**
   * The base loader for one `(cwd, agentDir)`, loading it on the first ask and reusing it after. A
   * load in flight is the entry, so two workers spawned together share one scan instead of racing
   * two; a failed load drops its entry, so the next worker retries instead of inheriting the failure.
   */
  acquire(
    cwd: string,
    agentDir: string,
    load: () => Promise<ResourceLoader>,
  ): Promise<ResourceLoader> {
    const key = `${cwd}\u0000${agentDir}`;
    const cached = this.#loaders.get(key);
    if (cached !== undefined) return cached;
    const loading = Promise.resolve()
      .then(load)
      .catch((error: unknown) => {
        // Only the entry this call created is dropped: a later load may already own the key.
        if (this.#loaders.get(key) === loading) this.#loaders.delete(key);
        throw error;
      });
    this.#loaders.set(key, loading);
    return loading;
  }

  /** Forget every base loader, so the next worker discovers the disk again. */
  clear(): void {
    this.#loaders.clear();
  }
}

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
  /** Builds one base loader; the default is the real `DefaultResourceLoader`. */
  createBaseLoader?: BaseResourceLoaderFactory;
  /**
   * Where a worker whose extensions are disabled reuses the scan its `(cwd, agentDir)` already paid
   * for. Absent loads a base per session, which is what a host outside the swarm asks for.
   */
  resourceCache?: ResourceLoaderCache;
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

/**
 * The loader one worker session runs on. The base loader scans the disk and the wrapper adds the
 * worker's own role block, so the two can be decided separately.
 *
 * A worker that loads no extensions reuses the base its swarm already discovered for the same
 * `(cwd, agentDir)`; one that loads any gets a base of its own, because a loaded extension's live
 * instances and their state must never reach a second worker. Sharing is only extended to the scan,
 * never to what a session builds from it: every session gets its own wrapper and its own
 * `SettingsManager`, and the shared base keeps the settings of the call that loaded it, which is all
 * a scan reads.
 */
const resourceLoaderFor = async (
  config: WorkerSessionConfig,
  input: { cwd: string; worker: WorkerPromptContext },
  settingsManager: SettingsManager,
  extensionOptions: WorkerExtensionLoaderOptions,
): Promise<ResourceLoader> => {
  const create = config.createBaseLoader ?? defaultBaseResourceLoader;
  const role = workerSystemPrompt(input.worker);
  // Only a worker that loads no extension at all shares a base: `"none"` and `[]` load nothing,
  // while an allowlist keeps `noExtensions` set to skip discovery and names the files it loads —
  // those live instances are exactly what no second worker may see.
  const sharesDiscovery =
    extensionOptions.noExtensions && extensionOptions.additionalExtensionPaths === undefined;
  if (sharesDiscovery && config.resourceCache !== undefined) {
    const base = await config.resourceCache.acquire(input.cwd, config.agentDir, async () => {
      const loader = create({
        cwd: input.cwd,
        agentDir: config.agentDir,
        settingsManager,
        extensionOptions,
      });
      // The key's one load: a reused base is never reloaded, so a second worker scans nothing.
      await loader.reload();
      return loader;
    });
    return new WorkerResourceLoader(base, role);
  }
  const own = create({
    cwd: input.cwd,
    agentDir: config.agentDir,
    settingsManager,
    extensionOptions,
  });
  await own.reload();
  return new WorkerResourceLoader(own, role);
};

const createWorkerSession = async (
  config: WorkerSessionConfig,
  input: { cwd: string; model: WorkerModel; worker: WorkerPromptContext },
  sessionManager: SessionManager,
): Promise<AgentSession> => {
  // The settings stay per worker even when the discovery result behind it is shared: the loader a
  // worker wraps may hold another worker's `SettingsManager`, and each session reads its own.
  const settingsManager = SettingsManager.create(input.cwd, config.agentDir);
  const extensionOptions = workerExtensionLoaderOptions(config.workerExtensions);
  // Loading the loader and creating the session are what re-enters this package in a worker's own
  // cwd; both run inside the guard so the package's factory can short-circuit there.
  const result = await runInWorkerSpawnContext(async () => {
    const resourceLoader = await resourceLoaderFor(
      config,
      input,
      settingsManager,
      extensionOptions,
    );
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
