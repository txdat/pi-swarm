import path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  loadSkillsFromDir,
  type ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { formatChars, MAX_DELIVERED_POST_CHARS, MAX_POST_CHARS } from "../board/board-store.ts";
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
Coordinate via post_message, read_board, swarm_wait, and swarm.
When a turn settles without swarm_wait, you are automatically parked (mentions_only: true) until an @mention wakes you; omit trailing swarm_wait unless you want mentions_only: false.
Until you have posted, settling without swarm_wait tells your spawner you ended without a result; call swarm_wait to wait without that notice.
Wakes arrive as "#<seq> <member>: <text>"; pass since=<seq> to read_board if needed, and skip posts a wake already showed you.
A post over ${formatChars(MAX_POST_CHARS)} chars is stored as "@<names> read <path>"; one up to ${formatChars(MAX_DELIVERED_POST_CHARS)} chars that names you, or is your helper's [done] result, arrives inline instead. Open a stub's file only if it mentions you or your current task needs it.
Your replies reach no one; only board posts do. Always post your result mentioning your spawner, even if your brief says to return it as your final answer.
When finished, post a concise summary starting with "[done]" mentioning your spawner (<= ~1,500 chars; cite #seq and file paths instead of logs/diffs).
Use @name only to wake members who must act now, never as a CC.
In "share" or "branch" workspaces, commit changes before reporting done.
You may spawn helpers with swarm(add) and check status/models or switch your model with swarm.
Your name, spawner, and workspace appear at the top of your initial brief message.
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
  // Parallel calls whose earlier siblings already have results end the branch with those results,
  // so the assistant turn that made the calls is the last message before them.
  const trailing = [...branch]
    .reverse()
    .find((entry) => entry.type === "message" && entry.message.role !== "toolResult");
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
export type WorkerSkills = "none" | "inherit";
export type WorkerContextFiles = "none" | "inherit";
export type WorkerThinkingLevel = Extract<
  ThinkingLevel,
  "off" | "minimal" | "low" | "medium" | "high" | "xhigh"
>;

const THINKING_LEVELS: ReadonlySet<string> = new Set<WorkerThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export const isWorkerThinkingLevel = (v: unknown): v is WorkerThinkingLevel =>
  typeof v === "string" && THINKING_LEVELS.has(v);

/**
 * The session surface the worker runtime drives. A structural type is used instead of `AgentSession`
 * or a wrapper: a cast hides a missing member until runtime, and a wrapper adds a layer that every
 * read passes through. Pi's session satisfies it unchanged.
 */
export interface WorkerSession {
  prompt: AgentSession["prompt"];
  sendCustomMessage: AgentSession["sendCustomMessage"];
  abort: AgentSession["abort"];
  waitForIdle: AgentSession["waitForIdle"];
  subscribe: AgentSession["subscribe"];
  setModel: AgentSession["setModel"];
  messages: AgentSession["messages"];
  model: AgentSession["model"];
  sessionId: AgentSession["sessionId"];
  sessionFile: AgentSession["sessionFile"];
  isStreaming: AgentSession["isStreaming"];
  state: Pick<AgentSession["state"], "streamingMessage" | "pendingToolCalls">;
  setThinkingLevel(level: WorkerThinkingLevel): void | Promise<void>;
  /** Reapply the configured default thinking level after a model switch, if the runtime has one. */
  resetThinkingLevel?(): void | Promise<void>;
  dispose(graceMs?: number): void | Promise<void>;
}

interface ModelIdentity {
  provider: string;
  id: string;
}

type ModelRefResolution<M extends ModelIdentity> =
  | { status: "resolved"; model: M; thinkingLevel?: WorkerThinkingLevel }
  | { status: "ambiguous"; candidates: readonly M[] }
  | { status: "not-found" };

const thinkingSuffix = (
  ref: string,
): { base: string; thinkingLevel: WorkerThinkingLevel } | undefined => {
  const colon = ref.lastIndexOf(":");
  if (colon < 0) return undefined;
  const thinkingLevel = ref.slice(colon + 1);
  return isWorkerThinkingLevel(thinkingLevel)
    ? { base: ref.slice(0, colon), thinkingLevel }
    : undefined;
};

export interface AgyModelRef {
  model: string;
  thinkingLevel?: WorkerThinkingLevel;
}

/**
 * Parses an external-runtime reference `agy#<model>[:<thinking>]`, keeping the prefix out of the
 * model ID. `undefined` for any other reference or a reference naming no model; `agy` itself
 * validates the model ID and level when the session opens.
 */
export const parseAgyModelRef = (ref: string): AgyModelRef | undefined => {
  if (!ref.startsWith("agy#")) return undefined;
  const rest = ref.slice("agy#".length);
  if (rest.length === 0) return undefined;
  const suffix = thinkingSuffix(rest);
  return suffix === undefined || suffix.base.length === 0
    ? { model: rest }
    : { model: suffix.base, thinkingLevel: suffix.thinkingLevel };
};

/**
 * Resolves Pi's `provider/id[:<thinking>]`. Like Pi, the suffix counts only when the whole
 * reference names no model, since ids such as `qwen/qwen3-coder:exacto` contain `:`.
 */
export const parseModelRef = <M>(
  ref: string,
  find: (provider: string, id: string) => M | undefined,
): { model: M; thinkingLevel?: WorkerThinkingLevel } | undefined => {
  const lookup = (text: string) => {
    const slash = text.indexOf("/");
    return slash <= 0 || slash === text.length - 1
      ? undefined
      : find(text.slice(0, slash), text.slice(slash + 1));
  };
  const whole = lookup(ref);
  if (whole !== undefined) return { model: whole };
  const suffix = thinkingSuffix(ref);
  if (suffix === undefined) return undefined;
  const model = lookup(suffix.base);
  return model === undefined ? undefined : { model, thinkingLevel: suffix.thinkingLevel };
};

/**
 * Resolves a reference the caller typed against `models`: `provider/id` or a bare model id such as
 * the vendor-qualified `deepseek-ai/deepseek-v4.1-flash-1214`, optionally followed by Pi's
 * `:<thinking>`. As in Pi's resolver, the whole text is tried first (`provider/id`, then id) and the
 * suffix counts only when it names no model. An id offered by several providers is ambiguous.
 */
export const resolveModelRef = <M extends ModelIdentity>(
  ref: string,
  models: readonly M[],
): ModelRefResolution<M> => {
  const match = (text: string): ModelRefResolution<M> => {
    const slash = text.indexOf("/");
    if (slash > 0) {
      const provider = text.slice(0, slash);
      const id = text.slice(slash + 1);
      const exact = models.find((model) => model.provider === provider && model.id === id);
      if (exact !== undefined) return { status: "resolved", model: exact };
    }
    const byId = models.filter((model) => model.id === text);
    const candidates = byId.filter(
      (model, index) => byId.findIndex((other) => other.provider === model.provider) === index,
    );
    if (candidates.length === 0) return { status: "not-found" };
    if (candidates.length > 1) return { status: "ambiguous", candidates };
    return { status: "resolved", model: candidates[0] };
  };
  const whole = match(ref);
  if (whole.status !== "not-found") return whole;
  const suffix = thinkingSuffix(ref);
  if (suffix === undefined) return whole;
  const base = match(suffix.base);
  return base.status === "resolved" ? { ...base, thinkingLevel: suffix.thinkingLevel } : base;
};

export const SWARM_TOOL_NAMES = ["post_message", "read_board", "swarm_wait", "swarm"] as const;

export const resolveWorkerTools = (
  settingsManager?: Pick<SettingsManager, "getDefaultTools">,
  platform: NodeJS.Platform = process.platform,
): string[] => {
  const defaults = settingsManager?.getDefaultTools();
  const hasPowershell = defaults?.includes("powershell") === true;
  const hasBash = defaults?.includes("bash") === true;
  const shellTools = hasPowershell
    ? hasBash
      ? ["bash", "powershell"]
      : ["powershell"]
    : platform === "win32" && defaults === undefined
      ? ["bash", "powershell"]
      : ["bash"];
  return ["read", ...shellTools, "edit", "write", ...SWARM_TOOL_NAMES];
};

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
const BUNDLED_MONITOR_SKILL_DIR = path.resolve(import.meta.dirname, "../../skills/swarm-monitor");

let cachedMonitorSkill: ReturnType<typeof loadSkillsFromDir> | undefined;

const bundledMonitorSkill = (): ReturnType<typeof loadSkillsFromDir> =>
  (cachedMonitorSkill ??= loadSkillsFromDir({
    dir: BUNDLED_MONITOR_SKILL_DIR,
    source: "pi-swarm",
  }));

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
  agentsFiles: ReturnType<ResourceLoader["getAgentsFiles"]>;
  systemPrompt: string | undefined;
  appendSystemPrompt: string[];
}

const snapshotStatic = (base: ResourceLoader, workerSkills: WorkerSkills): StaticResources => {
  let regularSkills: ReturnType<ResourceLoader["getSkills"]>;
  let monitorSkills: ReturnType<ResourceLoader["getSkills"]>;
  if (workerSkills === "none") {
    regularSkills = { skills: [], diagnostics: [] };
    monitorSkills = bundledMonitorSkill();
  } else {
    const rawSkills = base.getSkills();
    const sortedSkills = [...rawSkills.skills].sort(byNameAndPath);
    regularSkills = {
      skills: sortedSkills.filter((skill) => allowSkillFor(skill.name, false)),
      diagnostics: rawSkills.diagnostics,
    };
    const monitorList = sortedSkills.filter((skill) => allowSkillFor(skill.name, true));
    if (!monitorList.some((skill) => skill.name === MONITOR_SKILL)) {
      const bundled = bundledMonitorSkill();
      monitorSkills = {
        skills: [...monitorList, ...bundled.skills].sort(byNameAndPath),
        diagnostics: [...rawSkills.diagnostics, ...bundled.diagnostics],
      };
    } else {
      monitorSkills = { skills: monitorList, diagnostics: rawSkills.diagnostics };
    }
  }
  return {
    regularSkills,
    monitorSkills,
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
    agentsFilesOverride: () => shared.agentsFiles,
    systemPromptOverride: () => shared.systemPrompt,
    appendSystemPromptOverride: (own) => [
      ...new Set([...shared.appendSystemPrompt, ...own]),
      workerSystemPrompt(),
    ],
  };
};

/**
 * The loader of a worker that loads no extensions: everything it serves is already in the cache,
 * so it scans nothing on disk (a `DefaultResourceLoader` would reload settings and resolve
 * packages for every spawn). Its own extension runtime stays per worker.
 */
const staticWorkerLoader = (shared: StaticResources, monitor: boolean): ResourceLoader => {
  const overrides = workerOverrides(shared, monitor);
  const skills = overrides.skillsOverride?.({ skills: [], diagnostics: [] }) ?? {
    skills: [],
    diagnostics: [],
  };
  const appendSystemPrompt = overrides.appendSystemPromptOverride?.([]) ?? [];
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
  return {
    getExtensions: () => extensions,
    getSkills: () => skills,
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => shared.agentsFiles,
    getSystemPrompt: () => shared.systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => appendSystemPrompt,
    getAppendSystemPromptSources: () => [],
    extendResources: () => undefined,
    reload: async () => undefined,
  };
};

export class ResourceLoaderCache {
  readonly #entries = new Map<string, Promise<unknown>>();

  acquire<T>(cwd: string, agentDir: string, load: () => Promise<T>, variant = ""): Promise<T> {
    const key =
      variant === "" ? `${cwd}\u0000${agentDir}` : `${cwd}\u0000${agentDir}\u0000${variant}`;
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
  workerSkills?: WorkerSkills;
  workerContextFiles?: WorkerContextFiles;
  workerThinkingLevel?: WorkerThinkingLevel;
  customTools?: WorkerToolFactory;
  createSession?: SessionFactory;
  createBaseLoader?: BaseResourceLoaderFactory;
  resourceCache?: ResourceLoaderCache;
}

export interface StartWorkerSessionInput {
  cwd: string;
  repoRoot?: string | null;
  model: WorkerModel;
  worker: WorkerPromptContext;
  forkFrom?: string;
}

export interface ReopenWorkerSessionInput {
  cwd: string;
  repoRoot?: string | null;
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
  input: { cwd: string; repoRoot?: string | null; worker: WorkerPromptContext },
  settingsManager: SettingsManager,
  extensionOptions: WorkerExtensionLoaderOptions,
): Promise<ResourceLoader> => {
  const workerSkills = config.workerSkills ?? "none";
  const workerContextFiles = config.workerContextFiles ?? "none";
  const staticOptions: StaticResourceLoaderOptions = {
    // Headless workers prompt with `expandPromptTemplates: false`: neither is ever read.
    noPromptTemplates: true,
    noThemes: true,
    ...(workerSkills === "none" ? { noSkills: true } : {}),
    ...(workerContextFiles === "none" ? { noContextFiles: true } : {}),
  };
  const cacheCwd =
    workerSkills === "none" && workerContextFiles === "none" && input.repoRoot != null
      ? input.repoRoot
      : input.cwd;
  const variant = `${workerSkills}:${workerContextFiles}`;
  const create = config.createBaseLoader ?? defaultBaseResourceLoader;
  const loadStatic = async (): Promise<StaticResources> => {
    const loader = create({
      cwd: cacheCwd,
      agentDir: config.agentDir,
      settingsManager,
      extensionOptions: { noExtensions: true },
      staticOptions,
    });
    await loader.reload();
    return snapshotStatic(loader, workerSkills);
  };
  const shared =
    config.resourceCache === undefined
      ? await loadStatic()
      : await config.resourceCache.acquire(cacheCwd, config.agentDir, loadStatic, variant);
  const monitor = isMonitorName(input.worker.name);
  if (extensionOptions.noExtensions) return staticWorkerLoader(shared, monitor);
  const loader = create({
    cwd: input.cwd,
    agentDir: config.agentDir,
    settingsManager,
    extensionOptions,
    staticOptions: workerOverrides(shared, monitor),
  });
  await loader.reload();
  return loader;
};

const createWorkerSession = async (
  config: WorkerSessionConfig,
  input: {
    cwd: string;
    repoRoot?: string | null;
    model: WorkerModel;
    worker: WorkerPromptContext;
  },
  sessionManager: SessionManager,
): Promise<WorkerSession> => {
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
      ...(extensionOptions.noExtensions ? { tools: resolveWorkerTools(settingsManager) } : {}),
      ...(config.workerThinkingLevel === undefined
        ? {}
        : { thinkingLevel: config.workerThinkingLevel }),
    };
    const create = config.createSession ?? ((request) => createAgentSession(request.options));
    return create({ name: input.worker.name, options });
  });
  return result.session;
};

export const startWorkerSession = (
  config: WorkerSessionConfig,
  input: StartWorkerSessionInput,
): Promise<WorkerSession> =>
  createWorkerSession(config, input, sessionManagerFor(config.sessionDir, input));

export const reopenWorkerSession = (
  config: WorkerSessionConfig,
  input: ReopenWorkerSessionInput,
): Promise<WorkerSession> =>
  createWorkerSession(
    config,
    input,
    SessionManager.open(input.sessionFile, config.sessionDir, input.cwd),
  );
