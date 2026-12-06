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

type DefaultLoaderOptions = ConstructorParameters<typeof DefaultResourceLoader>[0];

export type StaticResourceLoaderOptions = Pick<
  DefaultLoaderOptions,
  | "noSkills"
  | "noPromptTemplates"
  | "noThemes"
  | "noContextFiles"
  | "skillsOverride"
  | "promptsOverride"
  | "themesOverride"
  | "agentsFilesOverride"
  | "systemPromptOverride"
  | "appendSystemPromptOverride"
>;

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

const COORDINATOR_ONLY_SKILLS = new Set(["swarm", "swarm-pane"]);
const MONITOR_SKILL = "swarm-monitor";

const allowSkillFor = (name: string, monitor: boolean): boolean =>
  !COORDINATOR_ONLY_SKILLS.has(name) && (monitor || name !== MONITOR_SKILL);

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const byNameAndPath = <T extends { name: string; filePath: string }>(left: T, right: T): number =>
  compareStrings(left.name, right.name) || compareStrings(left.filePath, right.filePath);

const mergeBy = <T>(base: T[], own: T[], key: (item: T) => string | undefined): T[] => {
  if (own.length === 0) return base;
  const seen = new Set(base.map(key).filter((value): value is string => value !== undefined));
  return [
    ...base,
    ...own.filter((item) => {
      const value = key(item);
      return value === undefined || !seen.has(value);
    }),
  ];
};

interface StaticResources {
  regularSkills: ReturnType<ResourceLoader["getSkills"]>;
  monitorSkills: ReturnType<ResourceLoader["getSkills"]>;
  prompts: ReturnType<ResourceLoader["getPrompts"]>;
  themes: ReturnType<ResourceLoader["getThemes"]>;
  agentsFiles: ReturnType<ResourceLoader["getAgentsFiles"]>;
  systemPrompt: string | undefined;
  appendSystemPrompt: string[];
}

const snapshotStatic = (base: ResourceLoader): StaticResources => {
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
    themes: base.getThemes(),
    agentsFiles: {
      agentsFiles: [...base.getAgentsFiles().agentsFiles].sort((left, right) =>
        compareStrings(left.path, right.path),
      ),
    },
    systemPrompt: base.getSystemPrompt(),
    appendSystemPrompt: base.getAppendSystemPrompt(),
  };
};

const workerOverrides = (
  shared: StaticResources,
  monitor: boolean,
): StaticResourceLoaderOptions => {
  const staticSkills = monitor ? shared.monitorSkills : shared.regularSkills;
  return {
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    skillsOverride: (own) => ({
      skills: mergeBy(
        staticSkills.skills,
        own.skills.filter((skill) => allowSkillFor(skill.name, monitor)),
        (skill) => skill.filePath,
      ),
      diagnostics: [...staticSkills.diagnostics, ...own.diagnostics],
    }),
    promptsOverride: (own) => ({
      prompts: mergeBy(shared.prompts.prompts, own.prompts, (prompt) => prompt.filePath),
      diagnostics: [...shared.prompts.diagnostics, ...own.diagnostics],
    }),
    themesOverride: (own) => ({
      themes: mergeBy(shared.themes.themes, own.themes, (theme) => theme.name ?? theme.sourcePath),
      diagnostics: [...shared.themes.diagnostics, ...own.diagnostics],
    }),
    agentsFilesOverride: () => shared.agentsFiles,
    systemPromptOverride: () => shared.systemPrompt,
    appendSystemPromptOverride: (own) => [
      ...new Set([...shared.appendSystemPrompt, ...own]),
      workerSystemPrompt(),
    ],
  };
};

export class ResourceLoaderCache {
  readonly #entries = new Map<string, Promise<unknown>>();

  acquire<T>(cwd: string, agentDir: string, load: () => Promise<T>): Promise<T> {
    const key = `${cwd}\u0000${agentDir}`;
    const cached = this.#entries.get(key) as Promise<T> | undefined;
    if (cached !== undefined) return cached;
    const loading = Promise.resolve()
      .then(load)
      .catch((error: unknown) => {
        if (this.#entries.get(key) === loading) this.#entries.delete(key);
        throw error;
      });
    this.#entries.set(key, loading);
    return loading;
  }

  clear(): void {
    this.#entries.clear();
  }
}

export interface WorkerSessionConfig {
  agentDir: string;
  modelRuntime: ModelRuntime;
  sessionDir: string;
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
  const loadStatic = async (): Promise<StaticResources> => {
    const loader = create({
      cwd: input.cwd,
      agentDir: config.agentDir,
      settingsManager,
      extensionOptions: { noExtensions: true },
    });
    await loader.reload();
    return snapshotStatic(loader);
  };
  const shared =
    config.resourceCache === undefined
      ? await loadStatic()
      : await config.resourceCache.acquire(input.cwd, config.agentDir, loadStatic);
  const perWorkerCreate = extensionOptions.noExtensions ? defaultBaseResourceLoader : create;
  const loader = perWorkerCreate({
    cwd: input.cwd,
    agentDir: config.agentDir,
    settingsManager,
    extensionOptions,
    staticOptions: workerOverrides(shared, isMonitorName(input.worker.name)),
  });
  await loader.reload();
  return loader;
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
