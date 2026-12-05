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
  type Theme,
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
 * The role block appended to every worker session's system prompt: the rules that keep a worker's
 * turn from ending silently, then the name the board tools post as, the role it acts in, who
 * spawned it, the channels it is subscribed to, and its workspace.
 *
 * The rules are the same text for every worker, so they come first: they sit inside the prefix each
 * worker on a `(cwd, agentDir)` shares, and only the identity lines after them differ per worker.
 */
export function workerSystemPrompt(context: WorkerPromptContext): string {
  const { name, role, workspace } = context;
  // A member added without channels is on the default channel, which is where its posts land.
  const channels = (context.channels.length === 0 ? [MAIN_CHANNEL] : context.channels).join(", ");
  return `<swarm_worker>
Call swarm_wait to park until a post mentions you instead of ending a turn that has no work left;
a wake arrives as a board post. A wake shows you the post that reached you as "#<seq> <member> in <channel>: <text>", so pass that #seq as the since cursor to read_board when you read the board, and do not read a post a wake already showed you.
Use post_message and read_board to coordinate with the swarm.
You are "${name}", a ${role} in a pi-swarm. Your board tools act as "${name}".
Your spawner is "${context.spawner ?? "unknown"}"; report completion and blockers to it with post_message.
You are subscribed to channels: ${channels}.
Your workspace is "${workspace.mode}" at ${workspace.path}.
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
  // The loader keeps only these paths once `noExtensions` skips host-wide discovery. A repeated
  // path keeps the place its first occurrence declared, so the loader loads what the user wrote.
  return { noExtensions: true, additionalExtensionPaths: [...new Set(workerExtensions)] };
};

/**
 * The static discovery a loader skips because the shared static base already owns it. A per-worker
 * extension-only loader sets every one of them: its job is the extension instances, not a second
 * scan of the files every worker on the key already read.
 */
export interface StaticResourceLoaderOptions {
  noSkills: true;
  noPromptTemplates: true;
  noThemes: true;
  noContextFiles: true;
}

/** Everything one loader is built from: the key it discovers for, and what it loads and skips. */
export interface BaseResourceLoaderInput {
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
  extensionOptions: WorkerExtensionLoaderOptions;
  /** Absent for the shared static base, which is the layer that owns the static discovery. */
  staticOptions?: StaticResourceLoaderOptions;
}

/**
 * Builds one loader: an object that scans the disk for a `(cwd, agentDir)`. It is a seam so a test
 * can count the loads and reloads one swarm costs, and the default is the real loader.
 */
export type BaseResourceLoaderFactory = (input: BaseResourceLoaderInput) => ResourceLoader;

/** The loader every worker session defaults to: the SDK's own `DefaultResourceLoader`. */
export const defaultBaseResourceLoader: BaseResourceLoaderFactory = (input) =>
  new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: input.agentDir,
    settingsManager: input.settingsManager,
    ...input.staticOptions,
    ...input.extensionOptions,
  });

/** What a per-worker extension loader skips: every static result the shared base already owns. */
const EXTENSION_ONLY_STATIC_OPTIONS: StaticResourceLoaderOptions = {
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
};

/** Order two strings by code unit, so the result does not depend on the host's locale. */
const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** A discovered entry's fixed order: by its name, and by the file it came from as the tiebreak. */
const byNameAndPath = <T extends { name: string; filePath: string }>(left: T, right: T): number =>
  compareStrings(left.name, right.name) || compareStrings(left.filePath, right.filePath);

/** The static results one scan reports, with the entries the cache fixes the order of. */
interface StaticResources {
  skills: ReturnType<ResourceLoader["getSkills"]>;
  prompts: ReturnType<ResourceLoader["getPrompts"]>;
  agentsFiles: ReturnType<ResourceLoader["getAgentsFiles"]>;
}

/** The order a shared scan's entries are read in: deterministic across runs and filesystems. */
const fixedStaticResources = (base: ResourceLoader): StaticResources => {
  const skills = base.getSkills();
  const prompts = base.getPrompts();
  return {
    skills: { skills: [...skills.skills].sort(byNameAndPath), diagnostics: skills.diagnostics },
    prompts: {
      prompts: [...prompts.prompts].sort(byNameAndPath),
      diagnostics: prompts.diagnostics,
    },
    agentsFiles: {
      agentsFiles: [...base.getAgentsFiles().agentsFiles].sort((left, right) =>
        compareStrings(left.path, right.path),
      ),
    },
  };
};

/**
 * The shared static base as the cache holds it: the raw scan with `skills`, `prompts`, and
 * `agentsFiles` in one fixed order, so every worker on the key builds the same prompt prefix
 * whatever order the filesystem enumerated. The order is taken once at load; a reload (a session's
 * own `/reload`) takes a new one after the scan.
 */
class StaticResourceLoader implements ResourceLoader {
  readonly #base: ResourceLoader;
  #static: StaticResources;

  constructor(base: ResourceLoader) {
    this.#base = base;
    this.#static = fixedStaticResources(base);
  }

  getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
    return this.#base.getExtensions();
  }

  getSkills(): ReturnType<ResourceLoader["getSkills"]> {
    return this.#static.skills;
  }

  getPrompts(): ReturnType<ResourceLoader["getPrompts"]> {
    return this.#static.prompts;
  }

  getThemes(): ReturnType<ResourceLoader["getThemes"]> {
    return this.#base.getThemes();
  }

  getAgentsFiles(): ReturnType<ResourceLoader["getAgentsFiles"]> {
    return this.#static.agentsFiles;
  }

  getSystemPrompt(): string | undefined {
    return this.#base.getSystemPrompt();
  }

  getSystemPromptSource(): ReturnType<ResourceLoader["getSystemPromptSource"]> {
    return this.#base.getSystemPromptSource();
  }

  getAppendSystemPrompt(): string[] {
    return this.#base.getAppendSystemPrompt();
  }

  getAppendSystemPromptSources(): ReturnType<ResourceLoader["getAppendSystemPromptSources"]> {
    return this.#base.getAppendSystemPromptSources();
  }

  extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
    this.#base.extendResources(paths);
    this.#static = fixedStaticResources(this.#base);
  }

  async reload(options?: Parameters<ResourceLoader["reload"]>[0]): Promise<void> {
    await this.#base.reload(options);
    this.#static = fixedStaticResources(this.#base);
  }
}

/** Base entries first, then the extension layer's, with a repeated file path kept once. */
const mergeByPath = <T extends { filePath: string }>(base: T[], own: T[]): T[] => {
  const seen = new Set(base.map((entry) => entry.filePath));
  return [...base, ...own.filter((entry) => !seen.has(entry.filePath))];
};

/** Base themes first, then the extension layer's, with a repeated theme kept once. */
const mergeThemes = (base: Theme[], own: Theme[]): Theme[] => {
  // A theme the base reported must not come back from the extension layer: the layer re-discovers
  // the same files. Both fields are optional, so a theme that sets neither cannot be told apart
  // from another one and is kept rather than dropped.
  const identity = (theme: Theme): string | undefined => theme.name ?? theme.sourcePath;
  const seen = new Set(base.map(identity).filter((value): value is string => value !== undefined));
  return [
    ...base,
    ...own.filter((theme) => {
      const id = identity(theme);
      return id === undefined || !seen.has(id);
    }),
  ];
};

/**
 * One worker's view of its two loaders. The shared static base owns every discovery result that
 * does not depend on the worker (skills, prompts, themes, context files, the base system prompt),
 * and only a worker that loads extensions gets the second loader, which owns those extensions and
 * nothing else. Two workers therefore read one disk scan without either one's extension instances
 * or identity reaching the other: the only part of the prompt this class adds is the role block.
 *
 * `extendResources()` belongs to the per-worker layer, never the shared base, because an
 * extension's `resources_discover` handler (`extendResourcesFromExtensions` in the SDK's
 * `agent-session`) contributes those paths to this worker alone. A session's own `reload()` still
 * reaches the shared base, which is what makes a worker-initiated reload re-read the disk for the
 * key rather than serve a stale scan.
 */
class WorkerResourceLoader implements ResourceLoader {
  readonly #base: ResourceLoader;
  readonly #extensions: ResourceLoader | undefined;
  /** The role block this worker appends to the shared base prompt. */
  readonly #role: string;

  constructor(base: ResourceLoader, role: string, extensions?: ResourceLoader) {
    this.#base = base;
    this.#role = role;
    this.#extensions = extensions;
  }

  getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
    return this.#extensions === undefined
      ? this.#base.getExtensions()
      : this.#extensions.getExtensions();
  }

  getSkills(): ReturnType<ResourceLoader["getSkills"]> {
    const base = this.#base.getSkills();
    const own = this.#extensions?.getSkills();
    // An extension-only layer with nothing to add leaves the shared arrays as they are, so two
    // workers on the key still read the very same discovery result.
    if (own === undefined || (own.skills.length === 0 && own.diagnostics.length === 0)) return base;
    return {
      skills: mergeByPath(base.skills, own.skills),
      diagnostics: [...base.diagnostics, ...own.diagnostics],
    };
  }

  getPrompts(): ReturnType<ResourceLoader["getPrompts"]> {
    const base = this.#base.getPrompts();
    const own = this.#extensions?.getPrompts();
    if (own === undefined || (own.prompts.length === 0 && own.diagnostics.length === 0))
      return base;
    return {
      prompts: mergeByPath(base.prompts, own.prompts),
      diagnostics: [...base.diagnostics, ...own.diagnostics],
    };
  }

  getThemes(): ReturnType<ResourceLoader["getThemes"]> {
    const base = this.#base.getThemes();
    const own = this.#extensions?.getThemes();
    if (own === undefined || (own.themes.length === 0 && own.diagnostics.length === 0)) return base;
    return {
      themes: mergeThemes(base.themes, own.themes),
      diagnostics: [...base.diagnostics, ...own.diagnostics],
    };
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

  /**
   * The shared base entries, then the extension-only layer's additions, then this worker's role
   * block. The extension layer re-discovers the same append file the base owns, so an entry both
   * report is stated once and only a per-worker addition changes the prompt.
   */
  getAppendSystemPrompt(): string[] {
    const base = this.#base.getAppendSystemPrompt();
    const own = this.#extensions?.getAppendSystemPrompt() ?? [];
    return [...new Set([...base, ...own]), this.#role];
  }

  getAppendSystemPromptSources(): ReturnType<ResourceLoader["getAppendSystemPromptSources"]> {
    return this.#base.getAppendSystemPromptSources();
  }

  extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
    // Extension-discovered paths stay local to this worker: the shared base is read-only to it.
    (this.#extensions ?? this.#base).extendResources(paths);
  }

  async reload(options?: Parameters<ResourceLoader["reload"]>[0]): Promise<void> {
    await this.#base.reload(options);
    await this.#extensions?.reload(options);
  }
}

/** Whether a worker loads any extension, and so needs a per-worker extension-only loader. */
const loadsExtensions = (options: WorkerExtensionLoaderOptions): boolean =>
  !options.noExtensions || options.additionalExtensionPaths !== undefined;

/**
 * The static discovery results one swarm reuses across the workers that share a `(cwd, agentDir)`:
 * one static base per key, loaded once, so a batch of `inherit` workers scans the static files once
 * instead of once per worker, whether or not they load extensions. It lives in one `WorkerRuntime`,
 * which is one `SwarmSession`'s:
 * Pi's `/reload` emits `session_shutdown` and then `session_start` (`src/extension/index.ts`), and
 * `session_start` opens a new `SwarmSession` with a new runtime, so a reload starts from an empty
 * cache instead of serving the scan it meant to redo. `dispose()` and `shutdown()` clear it too, for
 * the teardown no reopen follows.
 */
export class ResourceLoaderCache {
  readonly #loaders = new Map<string, Promise<ResourceLoader>>();

  /**
   * The static base for one `(cwd, agentDir)`, loading it on the first ask and reusing it after. A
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

  /** Forget every static base, so the next worker discovers the disk again. */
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
  /** Builds one loader; the default is the real `DefaultResourceLoader`. */
  createBaseLoader?: BaseResourceLoaderFactory;
  /**
   * Where a worker reuses the static scan its `(cwd, agentDir)` already paid for. Absent loads a
   * static base per session, which is what a host outside the swarm asks for.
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
 * The loader one worker session runs on, in two layers. The shared static base owns the disk scan
 * every worker on a `(cwd, agentDir)` reuses, whether or not the worker loads extensions; a worker
 * that loads any gets a second, extension-only loader of its own, because a loaded extension's live
 * instances and their state must never reach another worker. Sharing stops at the static scan:
 * every session gets its own wrapper and its own `SettingsManager`, and the shared base keeps the
 * settings of the call that loaded it, which is all a scan reads.
 *
 * Without a `resourceCache` (a host outside the swarm) the static base is loaded per session; the
 * extension layer's isolation is the same either way.
 */
const resourceLoaderFor = async (
  config: WorkerSessionConfig,
  input: { cwd: string; worker: WorkerPromptContext },
  settingsManager: SettingsManager,
  extensionOptions: WorkerExtensionLoaderOptions,
): Promise<ResourceLoader> => {
  const create = config.createBaseLoader ?? defaultBaseResourceLoader;
  const role = workerSystemPrompt(input.worker);
  const loadStaticBase = async (): Promise<ResourceLoader> => {
    const loader = create({
      cwd: input.cwd,
      agentDir: config.agentDir,
      settingsManager,
      // Extensions belong to the per-worker layer, so the shared base never loads one.
      extensionOptions: { noExtensions: true },
    });
    // The key's one load: a reused base is never reloaded, so a second worker scans nothing.
    await loader.reload();
    return new StaticResourceLoader(loader);
  };
  const base =
    config.resourceCache === undefined
      ? await loadStaticBase()
      : await config.resourceCache.acquire(input.cwd, config.agentDir, loadStaticBase);
  if (!loadsExtensions(extensionOptions)) return new WorkerResourceLoader(base, role);
  const extensions = create({
    cwd: input.cwd,
    agentDir: config.agentDir,
    settingsManager,
    extensionOptions,
    staticOptions: EXTENSION_ONLY_STATIC_OPTIONS,
  });
  await extensions.reload();
  return new WorkerResourceLoader(base, role, extensions);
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
