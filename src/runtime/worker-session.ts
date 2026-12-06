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
import { isMonitorName } from "./names.ts";
import { runInWorkerSpawnContext } from "./spawn-context.ts";

export interface SessionRequest {
  name: string;
  options: CreateAgentSessionOptions;
}

export type SessionFactory = (request: SessionRequest) => Promise<CreateAgentSessionResult>;
export type WorkerToolFactory = (workerName: string) => ToolDefinition[];
export type WorkerModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

export interface WorkerPromptContext {
  name: string;
}

const WORKER_SYSTEM_PROMPT = `<swarm_worker>
Coordinate through the shared board with post_message, read_board, and swarm_wait.
When a turn settles without an explicit swarm_wait call, you are automatically parked (mentions_only: true) until an @mention wakes you; no trailing swarm_wait is needed unless you want mentions_only: false.
A wake arrives as "#<seq> <member>: <text>"; pass since=<seq> to read_board if needed, and do not re-read posts a wake already showed you.
Post a concise summary starting with "[done]" and mentioning your spawner when you finish (keep posts <= ~1,500 chars; cite #seq and file paths instead of pasting logs or diffs).
Use @name only as a wakeup doorbell for members who must act now, never as a CC.
In a "share" or "branch" workspace, commit your changes before reporting done.
You may delegate subtasks with swarm(add) for helpers, and check status/models or switch your own model with swarm.
Your worker name, spawner, and workspace appear at the top of your initial brief message.
</swarm_worker>`;

/**
 * Static worker system prompt block, byte-identical across every worker so sessions sharing
 * `(cwd, agentDir)` hit the exact same prompt-cache prefix.
 */
export function workerSystemPrompt(): string {
  return WORKER_SYSTEM_PROMPT;
}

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

export type WorkerExtensions = "load" | "none";

export interface WorkerExtensionLoaderOptions {
  noExtensions: boolean;
}

export const workerExtensionLoaderOptions = (
  workerExtensions: WorkerExtensions | undefined,
): WorkerExtensionLoaderOptions => ({
  noExtensions: workerExtensions !== "load",
});

export interface StaticResourceLoaderOptions {
  noSkills: true;
  noPromptTemplates: true;
  noThemes: true;
  noContextFiles: true;
}

export interface BaseResourceLoaderInput {
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
  extensionOptions: WorkerExtensionLoaderOptions;
  staticOptions?: StaticResourceLoaderOptions;
}

export type BaseResourceLoaderFactory = (input: BaseResourceLoaderInput) => ResourceLoader;

export const defaultBaseResourceLoader: BaseResourceLoaderFactory = (input) =>
  new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: input.agentDir,
    settingsManager: input.settingsManager,
    ...input.staticOptions,
    ...input.extensionOptions,
  });

const EXTENSION_ONLY_STATIC_OPTIONS: StaticResourceLoaderOptions = {
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
};

const COORDINATOR_ONLY_SKILLS = new Set(["swarm", "swarm-pane"]);
const MONITOR_SKILL = "swarm-monitor";

const allowSkillFor = (name: string, monitor: boolean): boolean =>
  !COORDINATOR_ONLY_SKILLS.has(name) && (monitor || name !== MONITOR_SKILL);

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const byNameAndPath = <T extends { name: string; filePath: string }>(left: T, right: T): number =>
  compareStrings(left.name, right.name) || compareStrings(left.filePath, right.filePath);

interface StaticResources {
  regularSkills: ReturnType<ResourceLoader["getSkills"]>;
  monitorSkills: ReturnType<ResourceLoader["getSkills"]>;
  prompts: ReturnType<ResourceLoader["getPrompts"]>;
  agentsFiles: ReturnType<ResourceLoader["getAgentsFiles"]>;
}

const fixedStaticResources = (base: ResourceLoader): StaticResources => {
  const rawSkills = base.getSkills();
  const sortedSkills = [...rawSkills.skills].sort(byNameAndPath);
  const prompts = base.getPrompts();
  return {
    regularSkills: {
      skills: sortedSkills.filter((skill) => allowSkillFor(skill.name, false)),
      diagnostics: rawSkills.diagnostics,
    },
    monitorSkills: {
      skills: sortedSkills.filter((skill) => allowSkillFor(skill.name, true)),
      diagnostics: rawSkills.diagnostics,
    },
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

  getSkills(monitor = false): ReturnType<ResourceLoader["getSkills"]> {
    return monitor ? this.#static.monitorSkills : this.#static.regularSkills;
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

const mergeByPath = <T extends { filePath: string }>(base: T[], own: T[]): T[] => {
  const seen = new Set(base.map((entry) => entry.filePath));
  return [...base, ...own.filter((entry) => !seen.has(entry.filePath))];
};

const mergeThemes = (base: Theme[], own: Theme[]): Theme[] => {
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

class WorkerResourceLoader implements ResourceLoader {
  readonly #base: ResourceLoader;
  readonly #extensions: ResourceLoader | undefined;
  readonly #role: string;
  readonly #monitor: boolean;

  constructor(base: ResourceLoader, role: string, monitor: boolean, extensions?: ResourceLoader) {
    this.#base = base;
    this.#role = role;
    this.#monitor = monitor;
    this.#extensions = extensions;
  }

  getExtensions(): ReturnType<ResourceLoader["getExtensions"]> {
    return this.#extensions === undefined
      ? this.#base.getExtensions()
      : this.#extensions.getExtensions();
  }

  getSkills(): ReturnType<ResourceLoader["getSkills"]> {
    const base =
      this.#base instanceof StaticResourceLoader
        ? this.#base.getSkills(this.#monitor)
        : this.#base.getSkills();
    const own = this.#extensions?.getSkills();
    if (own === undefined || (own.skills.length === 0 && own.diagnostics.length === 0)) return base;
    const filteredOwn = own.skills.filter((skill) => allowSkillFor(skill.name, this.#monitor));
    return {
      skills: mergeByPath(base.skills, filteredOwn),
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

  getAppendSystemPrompt(): string[] {
    const base = this.#base.getAppendSystemPrompt();
    const own = this.#extensions?.getAppendSystemPrompt() ?? [];
    return [...new Set([...base, ...own]), this.#role];
  }

  getAppendSystemPromptSources(): ReturnType<ResourceLoader["getAppendSystemPromptSources"]> {
    return this.#base.getAppendSystemPromptSources();
  }

  extendResources(paths: Parameters<ResourceLoader["extendResources"]>[0]): void {
    (this.#extensions ?? this.#base).extendResources(paths);
  }

  async reload(options?: Parameters<ResourceLoader["reload"]>[0]): Promise<void> {
    await this.#base.reload(options);
    await this.#extensions?.reload(options);
  }
}

export class ResourceLoaderCache {
  readonly #loaders = new Map<string, Promise<ResourceLoader>>();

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
        if (this.#loaders.get(key) === loading) this.#loaders.delete(key);
        throw error;
      });
    this.#loaders.set(key, loading);
    return loading;
  }

  clear(): void {
    this.#loaders.clear();
  }
}

export interface WorkerSessionConfig {
  agentDir: string;
  modelRuntime: ModelRuntime;
  sessionDir: string;
  thinkingLevel?: ThinkingLevel;
  workerExtensions?: WorkerExtensions;
  customTools?: WorkerToolFactory;
  createSession?: SessionFactory;
  createBaseLoader?: BaseResourceLoaderFactory;
  resourceCache?: ResourceLoaderCache;
}

export interface StartWorkerSessionInput {
  cwd: string;
  model: WorkerModel;
  worker: WorkerPromptContext;
  forkFrom?: string;
}

export interface ReopenWorkerSessionInput {
  cwd: string;
  model: WorkerModel;
  worker: WorkerPromptContext;
  sessionFile: string;
}

const sessionManagerFor = (sessionDir: string, input: StartWorkerSessionInput): SessionManager => {
  if (input.forkFrom === undefined) return SessionManager.create(input.cwd, sessionDir);
  const forked = SessionManager.forkFrom(input.forkFrom, input.cwd, sessionDir);
  settleForkedLeaf(forked);
  return forked;
};

const resourceLoaderFor = async (
  config: WorkerSessionConfig,
  input: { cwd: string; worker: WorkerPromptContext },
  settingsManager: SettingsManager,
  extensionOptions: WorkerExtensionLoaderOptions,
): Promise<ResourceLoader> => {
  const create = config.createBaseLoader ?? defaultBaseResourceLoader;
  const role = workerSystemPrompt();
  const monitor = isMonitorName(input.worker.name);
  const loadStaticBase = async (): Promise<ResourceLoader> => {
    const loader = create({
      cwd: input.cwd,
      agentDir: config.agentDir,
      settingsManager,
      extensionOptions: { noExtensions: true },
    });
    await loader.reload();
    return new StaticResourceLoader(loader);
  };
  const base =
    config.resourceCache === undefined
      ? await loadStaticBase()
      : await config.resourceCache.acquire(input.cwd, config.agentDir, loadStaticBase);
  if (extensionOptions.noExtensions) return new WorkerResourceLoader(base, role, monitor);
  const extensions = create({
    cwd: input.cwd,
    agentDir: config.agentDir,
    settingsManager,
    extensionOptions,
    staticOptions: EXTENSION_ONLY_STATIC_OPTIONS,
  });
  await extensions.reload();
  return new WorkerResourceLoader(base, role, monitor, extensions);
};

const createWorkerSession = async (
  config: WorkerSessionConfig,
  input: { cwd: string; model: WorkerModel; worker: WorkerPromptContext },
  sessionManager: SessionManager,
): Promise<AgentSession> => {
  const settingsManager = SettingsManager.create(input.cwd, config.agentDir);
  const extensionOptions = workerExtensionLoaderOptions(config.workerExtensions);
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

export const startWorkerSession = (
  config: WorkerSessionConfig,
  input: StartWorkerSessionInput,
): Promise<AgentSession> =>
  createWorkerSession(config, input, sessionManagerFor(config.sessionDir, input));

export const reopenWorkerSession = (
  config: WorkerSessionConfig,
  input: ReopenWorkerSessionInput,
): Promise<AgentSession> =>
  createWorkerSession(
    config,
    input,
    SessionManager.open(input.sessionFile, config.sessionDir, input.cwd),
  );
