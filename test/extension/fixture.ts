import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type FauxModelDefinition,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  type Model,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionResult,
  createAgentSession,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  ModelRuntime,
  type RegisteredCommand,
  type ToolDefinition,
  type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import {
  createSwarmExtension,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type SwarmExtensionOptions,
} from "../../src/extension/index.ts";
import type { WatchdogScheduler } from "../../src/extension/watchdog.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import type { SessionRequest } from "../../src/runtime/worker-runtime.ts";
import type { WorkerExtensions } from "../../src/runtime/worker-session.ts";

export interface UiCalls {
  notify: [string, string | undefined][];
  setWidget: [string, unknown][];
  setStatus: [string, string | undefined][];
  custom: unknown[][];
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

export interface FakePi {
  active: string[];
  tools: Map<string, ToolDefinition>;
  commands: Map<string, RegisteredCommand>;
  shortcuts: Map<
    string,
    { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }
  >;
  handlers: Map<string, Handler[]>;
  sent: { message: Record<string, unknown>; options: Record<string, unknown> | undefined }[];
  sentUser: { content: unknown; options: Record<string, unknown> | undefined }[];
  usages: UsageRecord[];
  thinkingLevels: string[];
}

export interface ExtensionInstance {
  pi: FakePi;
  ctx: ExtensionContext;
  uiCalls: UiCalls;
  tools: Map<string, ToolDefinition>;
  activeTools(): string[];
  call(name: string, params: unknown): Promise<{ content: { type: string; text: string }[] }>;
  command(name: string, args?: string): Promise<void>;
  shortcut(name: string): Promise<void>;
  emit(
    event:
      | "session_start"
      | "session_before_switch"
      | "session_shutdown"
      | "before_agent_start"
      | "agent_start"
      | "agent_settled"
      | "model_select",
    payload: Record<string, unknown>,
  ): Promise<unknown>;
  /**
   * Select one of the fixture's faux models as the host's: `ctx.model` moves and the host fires
   * `model_select`, the way `pi.setModel` does.
   */
  selectModel(id: string): Promise<unknown>;
  /** Set what `ctx.sessionManager.getSessionFile()` returns from now on. */
  setSessionFile(file: string | undefined): void;
}

/** The host state a test moves between events: the model in use and the session file, if any. */
interface HostState {
  model: Model<string>;
  sessionFile: string | undefined;
}

export interface ExtensionHarnessOptions {
  provider?: string;
  models?: FauxModelDefinition[];
  /**
   * Awaited inside the harness's `createSession` before it calls `createAgentSession`, so a test can
   * hold one creation open or read a state that exists only inside it, such as a spawn window. The
   * instance a test reads through is created inside `start()`, so the hook reaches it through a
   * binding the test assigns after `start()` resolves: it fires only for worker sessions created
   * after that assignment.
   */
  beforeSession?: (request: SessionRequest) => Promise<void> | void;
  /**
   * The extensions worker sessions load; defaults to `"none"`, since a bare harness mounts none.
   * A test that allowlists a file under the harness's own `base` sets this after
   * `createExtensionHarness` resolves, because that path exists only then.
   */
  workerExtensions?: WorkerExtensions;
}

export interface ExtensionHarness {
  base: string;
  agentDir: string;
  repo: string;
  sessionId: string;
  swarmDir: string;
  faux: ReturnType<typeof fauxProvider>;
  modelRef: string;
  /** The `provider/id` ref of one of the fixture's faux models. */
  modelRefFor: (id: string) => string;
  modelRuntime: ModelRuntime;
  /** Every worker session the real SDK created, by worker name, in creation order. */
  sessions: Map<string, AgentSession[]>;
  /** The prompts each worker session was dispatched, by worker name, in dispatch order. */
  prompts: Map<string, { text: string; options: unknown }[]>;
  /** The instances started through this harness, in start order. */
  instances: ExtensionInstance[];
  respond: (steps: FauxResponseStep[]) => void;
  start: (options?: {
    mode?: string;
    sessionId?: string;
    shutdownTimeoutMs?: number;
    /** Whether the host reports itself idle; a streaming host passes `false`. */
    idle?: boolean;
    /** The models the host scoped this session to, as Pi resolves `--models`; empty is unscoped. */
    scopedModels?: readonly Model<string>[];
    watchdog?: { scheduler?: WatchdogScheduler };
    /** The live-worker cap the host configures; omitted keeps the extension's default. */
    maxLiveWorkers?: number;
    /** Omit `pi.appendUsage` to simulate a minimal host mock. */
    omitAppendUsage?: boolean;
    failToolRegistration?: boolean;
  }) => Promise<ExtensionInstance>;
  sessionsFor: (name: string) => AgentSession[];
  sessionFor: (name: string) => AgentSession;
  cleanup: () => Promise<void>;
}

const known = (pi: FakePi): Set<string> => new Set(["read", ...pi.tools.keys()]);

const setActive = (pi: FakePi, names: string[]): void => {
  const allowed = known(pi);
  pi.active = [...new Set(names.filter((name) => allowed.has(name)))];
};

/** The harness's `ctx.ui` records every call so a test can assert TUI-only behavior. */
const createContext = (
  mode: string,
  repo: string,
  sessionId: string,
  host: HostState,
  models: readonly Model<string>[],
  scoped: readonly Model<string>[],
  idle: boolean,
): {
  ctx: ExtensionContext;
  uiCalls: UiCalls;
} => {
  const uiCalls: UiCalls = { notify: [], setWidget: [], setStatus: [], custom: [] };
  const ctx = {
    get mode() {
      return mode;
    },
    cwd: repo,
    ui: {
      notify: (message: string, type?: string) => uiCalls.notify.push([message, type]),
      setWidget: (key: string, content: unknown) => uiCalls.setWidget.push([key, content]),
      setStatus: (key: string, text?: string) => uiCalls.setStatus.push([key, text]),
      custom: (...args: unknown[]) => {
        uiCalls.custom.push(args);
        return Promise.resolve(undefined);
      },
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => host.sessionFile,
    },
    modelRegistry: {
      getAvailable: () => [...models],
      getAll: () => [...models],
      find: (provider: string, id: string) =>
        models.find((entry) => entry.provider === provider && entry.id === id),
    },
    scopedModels: scoped.map((model) => ({ model })),
    get model() {
      return host.model;
    },
    isIdle: () => idle,
  } as unknown as ExtensionContext;
  return { ctx, uiCalls };
};

/**
 * One extension host on a temp agent directory: the fake `ExtensionAPI` and context Pi would
 * supply, the real `ModelRuntime` over the faux provider, and the real `createAgentSession`, whose
 * sessions this records so a test can drive and inspect a worker's turn.
 */
export async function createExtensionHarness(
  harnessOptions: ExtensionHarnessOptions = {},
): Promise<ExtensionHarness> {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-extension-"));
  const agentDir = path.join(base, "agent");
  const repo = path.join(base, "repo");
  await mkdir(agentDir, { recursive: true });
  await mkdir(repo, { recursive: true });

  const faux = fauxProvider({
    ...(harnessOptions.provider === undefined ? {} : { provider: harnessOptions.provider }),
    models: harnessOptions.models ?? [{ id: "faux-1" }, { id: "faux-2" }],
  });
  const model = faux.getModel();
  const models = [...faux.models];
  const modelRef = `${model.provider}/${model.id}`;
  const modelRefFor = (id: string): string => `${model.provider}/${id}`;
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(faux.provider.id, "test");

  const sessions = new Map<string, AgentSession[]>();
  const prompts = new Map<string, { text: string; options: unknown }[]>();
  const instances: ExtensionInstance[] = [];
  const sessionId = "s1";

  const createSession = async (request: SessionRequest): Promise<CreateAgentSessionResult> => {
    // The hook runs while the roster row still reads `spawning`: the session it is about to create
    // is what moves that row to `working`, so a test sees the spawn window only here.
    await harnessOptions.beforeSession?.(request);
    const result = await createAgentSession(request.options);
    const session = result.session;
    const name = request.name;
    const list = sessions.get(name) ?? [];
    list.push(session);
    sessions.set(name, list);
    const dispatched = prompts.get(name) ?? [];
    prompts.set(name, dispatched);
    const original = session.prompt.bind(session);
    session.prompt = (text: string, options?: Parameters<AgentSession["prompt"]>[1]) => {
      dispatched.push({ text, options });
      return original(text, options);
    };
    return result;
  };

  const options: SwarmExtensionOptions = {
    agentDir,
    modelRuntime,
    createSession,
  };

  const start = async (
    startOptions: {
      mode?: string;
      sessionId?: string;
      shutdownTimeoutMs?: number;
      idle?: boolean;
      /** The models the host scoped this session to, as Pi resolves `--models`; empty is unscoped. */
      scopedModels?: readonly Model<string>[];
      watchdog?: { scheduler?: WatchdogScheduler };
      maxLiveWorkers?: number;
      omitAppendUsage?: boolean;
      /** Makes the host throw from `registerTool`, as a failed `session_start` bind. */
      failToolRegistration?: boolean;
    } = {},
  ): Promise<ExtensionInstance> => {
    const pi: FakePi = {
      active: ["read"],
      tools: new Map(),
      commands: new Map(),
      shortcuts: new Map(),
      handlers: new Map(),
      sent: [],
      sentUser: [],
      usages: [],
      thinkingLevels: [],
    };
    // The host's own switch, assigned once `emit` exists: it moves `ctx.model` and fires
    // `model_select` for a model it was not already on, the way `pi.setModel` does.
    let selectHostModel: (next: Model<string>) => Promise<unknown> = async () => undefined;
    const api = {
      on: (event: string, handler: Handler) => {
        const list = pi.handlers.get(event) ?? [];
        list.push(handler);
        pi.handlers.set(event, list);
        return () => {
          const index = list.indexOf(handler);
          if (index >= 0) list.splice(index, 1);
        };
      },
      registerTool: (tool: ToolDefinition) => {
        if (startOptions.failToolRegistration) throw new Error("registration refused");
        pi.tools.set(tool.name, tool);
        if (tool.defaultActive !== false) setActive(pi, [...pi.active, tool.name]);
      },
      registerCommand: (name: string, command: RegisteredCommand) => {
        pi.commands.set(name, command);
      },
      registerShortcut: (
        name: string,
        options: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void },
      ) => {
        pi.shortcuts.set(name, options);
      },
      getSettings: () => ({}),
      getActiveTools: () => [...pi.active],
      setActiveTools: (names: string[]) => setActive(pi, names),
      sendMessage: (message: Record<string, unknown>, sendOptions?: Record<string, unknown>) => {
        pi.sent.push({ message, options: sendOptions });
      },
      sendUserMessage: (content: unknown, sendOptions?: Record<string, unknown>) => {
        pi.sentUser.push({ content, options: sendOptions });
      },
      ...(startOptions.omitAppendUsage
        ? {}
        : {
            appendUsage: (record: UsageRecord) => {
              pi.usages.push(record);
            },
          }),
      setModel: async (model: Model<string>) => {
        const selectable = models.some(
          (entry) => entry.provider === model.provider && entry.id === model.id,
        );
        if (!selectable) return false;
        await selectHostModel(model);
        return true;
      },
      setThinkingLevel: (level: string) => {
        pi.thinkingLevels.push(level);
      },
      getAllTools: () => [...pi.tools.values()],
    } as unknown as ExtensionAPI;

    const host: HostState = { model, sessionFile: undefined };
    const { ctx, uiCalls } = createContext(
      startOptions.mode ?? "json",
      repo,
      startOptions.sessionId ?? sessionId,
      host,
      models,
      startOptions.scopedModels ?? [],
      startOptions.idle ?? true,
    );
    createSwarmExtension(api, {
      ...options,
      workerExtensions: harnessOptions.workerExtensions ?? "none",
      ...(startOptions.shutdownTimeoutMs === undefined
        ? {}
        : { shutdownTimeoutMs: startOptions.shutdownTimeoutMs }),
      ...(startOptions.watchdog === undefined ? {} : { watchdog: startOptions.watchdog }),
      ...(startOptions.maxLiveWorkers === undefined
        ? {}
        : { maxLiveWorkers: startOptions.maxLiveWorkers }),
    });

    const emit = async (
      event:
        | "session_start"
        | "session_before_switch"
        | "session_shutdown"
        | "before_agent_start"
        | "agent_settled"
        | "model_select",
      payload: Record<string, unknown>,
    ): Promise<unknown> => {
      const list = pi.handlers.get(event) ?? [];
      if (event === "session_start" && list.length === 0) {
        throw new Error("the extension registered no session_start handler");
      }
      let result: unknown;
      for (const handler of list) {
        const next = await handler({ type: event, ...payload }, ctx);
        if (next !== undefined) result = next;
      }
      return result;
    };

    selectHostModel = async (next) => {
      const previous = host.model;
      host.model = next;
      // `pi.setModel` emits nothing when the model does not change, so neither does this.
      if (previous.provider === next.provider && previous.id === next.id) return undefined;
      return emit("model_select", { model: next, previousModel: previous, source: "set" });
    };

    const instance: ExtensionInstance = {
      pi,
      ctx,
      uiCalls,
      tools: pi.tools,
      activeTools: () => [...pi.active],
      call: async (name: string, params: unknown) => {
        const tool = pi.tools.get(name);
        if (tool === undefined) throw new Error(`tool "${name}" is not registered`);
        return (await tool.execute(
          "call-1",
          params as never,
          undefined,
          undefined,
          ctx as never,
        )) as {
          content: { type: string; text: string }[];
        };
      },
      command: async (name: string, args = "") => {
        const command = pi.commands.get(name);
        if (command === undefined) throw new Error(`command "${name}" is not registered`);
        await command.handler(args, ctx as unknown as ExtensionCommandContext);
      },
      shortcut: async (name: string) => {
        const shortcut = pi.shortcuts.get(name);
        if (shortcut === undefined) throw new Error(`shortcut "${name}" is not registered`);
        await shortcut.handler(ctx);
      },
      emit,
      selectModel: async (id: string) => {
        const next = faux.getModel(id);
        if (next === undefined) throw new Error(`the fixture has no faux model "${id}"`);
        return selectHostModel(next);
      },
      setSessionFile: (file: string | undefined) => {
        host.sessionFile = file;
      },
    };
    instances.push(instance);
    await emit(
      "session_start",
      startOptions.sessionId === undefined ? { reason: "startup" } : { reason: "resume" },
    );
    return instance;
  };

  return {
    base,
    agentDir,
    repo,
    sessionId,
    get swarmDir() {
      return swarmDirFor(agentDir, sessionId);
    },
    faux,
    modelRef,
    modelRefFor,
    modelRuntime,
    sessions,
    prompts,
    instances,
    respond: (steps) => faux.appendResponses(steps),
    start,
    sessionsFor: (name) => sessions.get(name) ?? [],
    sessionFor: (name) => {
      const list = sessions.get(name) ?? [];
      const session = list.at(-1);
      if (session === undefined) throw new Error(`no session recorded for "${name}"`);
      return session;
    },
    cleanup: async () => {
      for (const instance of instances) {
        try {
          await instance.emit("session_shutdown", { reason: "quit" });
        } catch {
          // A test that already shut an instance down owns the rest of its cleanup.
        }
      }
      await rm(base, { recursive: true, force: true });
    },
  };
}

/** The directory the extension binds for one session, with its id containment applied. */
export const swarmDirFor = (agentDir: string, sessionId: string): string =>
  path.join(agentDir, "swarm", sessionId.replace(/[^A-Za-z0-9_-]/g, "_"));

export const member = (name: string, overrides: Partial<RosterMember> = {}): RosterMember => {
  const state = overrides.state ?? "working";
  const status = overrides.status ?? (state === "stopped" || state === "killed" ? state : "active");
  return {
    name,
    status,
    state,
    model: "faux/faux-1",
    spawner: "coordinator",
    depth: 1,
    sessionFile: null,
    workspaceRecord: null,
    parkedOn: null,
    parkedMode: null,
    ...overrides,
  };
};

export const coordinator = (overrides: Partial<RosterMember> = {}): RosterMember =>
  member("coordinator", { spawner: null, depth: 0, state: "waiting", ...overrides });

export const writeRoster = async (
  swarmDir: string,
  title: string | null,
  members: readonly RosterMember[],
): Promise<string> => {
  await mkdir(swarmDir, { recursive: true });
  const file = path.join(swarmDir, "roster.json");
  const persisted = members.map(({ state: _state, ...row }) => row);
  await writeFile(file, `${JSON.stringify({ title, members: persisted }, null, 2)}\n`);
  return file;
};

export const boardLine = (post: {
  seq: number;
  member: string;
  channel?: string;
  text: string;
  mentions?: string[];
}): string =>
  JSON.stringify({
    seq: post.seq,
    ts: "2025-01-01T00:00:00.000Z",
    member: post.member,
    text: post.text,
    mentions: post.mentions ?? [],
  });

export const toolText = (result: { content: { type: string; text: string }[] }): string =>
  result.content[0].text;

export interface ParsedStatusRow {
  name: string;
  state: string;
  spawner: string | null;
  depth: number;
  model: string | null;
  workspace: { mode: string; path: string };
  parkedOn: number | null;
  parkedMode: "mentions" | "anything" | null;
  readSeq: number;
  lastPostSeq: number;
  lastPostTs: string | null;
}

export interface ParsedStatus {
  kind: "roster";
  title: string | null;
  killedCount: number;
  members: ParsedStatusRow[];
}

export const parseStatus = (result: {
  content: { type: string; text: string }[];
}): ParsedStatus => {
  const lines = toolText(result).split("\n");
  const header = /^title: (.+) \| killed: (\d+)$/.exec(lines[0] ?? "");
  if (header === null) throw new Error(`unexpected status header: ${lines[0]}`);
  const title = header[1] === "(none)" ? null : header[1];
  const killedCount = Number(header[2]);
  if (lines[1] === "(no members)") return { kind: "roster", title, killedCount, members: [] };
  const members: ParsedStatusRow[] = [];
  for (const line of lines.slice(2)) {
    if (line.trim() === "") continue;
    const [name, state, rawFrom, rawModel, rawWs, rawPark, rawRead, rawLast] = line
      .trim()
      .split(/ {2,}/);
    let spawner: string | null = null;
    let depth = 0;
    if (rawFrom !== "-") {
      const m = /^(.+)\(d(\d+)\)$/.exec(rawFrom);
      if (m !== null) {
        spawner = m[1];
        depth = Number(m[2]);
      }
    }
    const colon = rawWs.indexOf(":");
    const workspace = {
      mode: colon >= 0 ? rawWs.slice(0, colon) : rawWs,
      path: colon >= 0 ? rawWs.slice(colon + 1) : "",
    };
    let parkedOn: number | null = null;
    let parkedMode: "mentions" | "anything" | null = null;
    if (rawPark !== "-") {
      const m = /^(\d+)\((mentions|any)\)$/.exec(rawPark);
      if (m !== null) {
        parkedOn = Number(m[1]);
        parkedMode = m[2] === "any" ? "anything" : "mentions";
      }
    }
    let lastPostSeq = 0;
    let lastPostTs: string | null = null;
    if (rawLast !== "-") {
      const m = /^#(\d+)(?:@(.+))?$/.exec(rawLast);
      if (m !== null) {
        lastPostSeq = Number(m[1]);
        lastPostTs = m[2] ?? null;
      }
    }
    members.push({
      name,
      state,
      spawner,
      depth,
      model: rawModel === "-" ? null : rawModel,
      workspace,
      parkedOn,
      parkedMode,
      readSeq: Number(rawRead),
      lastPostSeq,
      lastPostTs,
    });
  }
  return { kind: "roster", title, killedCount, members };
};

export const parsePosts = (result: {
  content: { type: string; text: string }[];
}): {
  kind: "posts";
  head: number;
  cursor: number | null;
  posts: { seq: number; member: string; text: string }[];
} => {
  const text = toolText(result);
  const firstNl = text.indexOf("\n");
  const headLine = firstNl >= 0 ? text.slice(0, firstNl) : text;
  const headMatch = /^head: (\d+)(?: \| cursor: (\d+))?$/.exec(headLine);
  if (headMatch === null) throw new Error(`unexpected read_board header: ${headLine}`);
  const head = Number(headMatch[1]);
  const cursor = headMatch[2] === undefined ? null : Number(headMatch[2]);
  const body = firstNl >= 0 ? text.slice(firstNl + 1) : "";
  if (body === "(no posts)" || body === "") return { kind: "posts", head, cursor, posts: [] };
  const chunks = body.split(/\n(?=#\d+ [a-z0-9_-]+: )/);
  const posts = chunks.map((chunk) => {
    const m = /^#(\d+) ([a-z0-9_-]+): ([\s\S]*)$/.exec(chunk);
    if (m === null) throw new Error(`unexpected post chunk: ${chunk}`);
    return { seq: Number(m[1]), member: m[2], text: m[3] };
  });
  return { kind: "posts", head, cursor, posts };
};

export const parsePost = (result: {
  content: { type: string; text: string }[];
}): { seq: number; warnings: string[] } => {
  const lines = toolText(result).split("\n");
  const m = /^#(\d+)$/.exec(lines[0] ?? "");
  if (m === null) throw new Error(`unexpected post_message output: ${toolText(result)}`);
  const warnings = lines.slice(1).map((line) => line.replace(/^warn: /, ""));
  return { seq: Number(m[1]), warnings };
};

export const parseAdded = (result: {
  content: { type: string; text: string }[];
}): { members: { name: string; briefSeq: number; briefWarnings: string[] }[] } => {
  const members: { name: string; briefSeq: number; briefWarnings: string[] }[] = [];
  for (const line of toolText(result).split("\n")) {
    const added = /^added ([a-z0-9_-]+) \(#(\d+), /.exec(line);
    if (added !== null) {
      members.push({ name: added[1], briefSeq: Number(added[2]), briefWarnings: [] });
      continue;
    }
    const warn = /^warn: ([a-z0-9_-]+): ([\s\S]+)$/.exec(line);
    if (warn !== null) {
      const target = members.find((m) => m.name === warn[1]);
      if (target !== undefined) target.briefWarnings.push(warn[2]);
    }
  }
  return { members };
};

export const parseModel = (result: {
  content: { type: string; text: string }[];
}): { name: string; model: string; state: string; switched: string } => {
  const text = toolText(result);
  const m = /^model ([a-z0-9_-]+): ([^ ]+) \(([^,]+), ([^)]+)\)$/.exec(text);
  if (m === null) throw new Error(`unexpected model output: ${text}`);
  return { name: m[1], model: m[2], state: m[3], switched: m[4] };
};

export const toolResult = <T>(result: { content: { type: string; text: string }[] }): T =>
  JSON.parse(result.content[0].text) as T;

export { DEFAULT_SHUTDOWN_TIMEOUT_MS, fauxAssistantMessage };
