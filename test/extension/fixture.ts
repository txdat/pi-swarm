import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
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
    watchdog?: { intervalMs?: number; scheduler?: WatchdogScheduler };
    /** The live-worker cap the host configures; omitted keeps the extension's default. */
    maxLiveWorkers?: number;
    /** How long a worker may stay `waiting` before it is suspended; omitted never suspends. */
    idleTimeoutMs?: number;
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

  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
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
      watchdog?: { intervalMs?: number; scheduler?: WatchdogScheduler };
      maxLiveWorkers?: number;
      idleTimeoutMs?: number;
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
      getActiveTools: () => [...pi.active],
      setActiveTools: (names: string[]) => setActive(pi, names),
      sendMessage: (message: Record<string, unknown>, sendOptions?: Record<string, unknown>) => {
        pi.sent.push({ message, options: sendOptions });
      },
      sendUserMessage: (content: unknown, sendOptions?: Record<string, unknown>) => {
        pi.sentUser.push({ content, options: sendOptions });
      },
      setModel: async (model: Model<string>) => {
        const selectable = models.some(
          (entry) => entry.provider === model.provider && entry.id === model.id,
        );
        if (!selectable) return false;
        await selectHostModel(model);
        return true;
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
      ...(startOptions.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMs: startOptions.idleTimeoutMs }),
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

export const member = (name: string, overrides: Partial<RosterMember> = {}): RosterMember => ({
  name,
  role: "worker",
  state: "working",
  model: "faux/faux-1",
  channels: ["main"],
  spawner: "coordinator",
  depth: 1,
  sessionFile: null,
  workspaceRecord: null,
  parkedOn: null,
  ...overrides,
});

export const coordinator = (overrides: Partial<RosterMember> = {}): RosterMember =>
  member("coordinator", { role: "coordinator", spawner: null, depth: 0, ...overrides });

/** Write one roster document where the extension will look for it. */
export const writeRoster = async (
  swarmDir: string,
  title: string | null,
  members: readonly RosterMember[],
): Promise<string> => {
  await mkdir(swarmDir, { recursive: true });
  const file = path.join(swarmDir, "roster.json");
  await writeFile(file, `${JSON.stringify({ title, members }, null, 2)}\n`);
  return file;
};

/** One complete board line, as `BoardStore` appends it. */
export const boardLine = (post: {
  seq: number;
  member: string;
  channel: string;
  text: string;
  mentions?: string[];
}): string =>
  JSON.stringify({
    seq: post.seq,
    ts: "2025-01-01T00:00:00.000Z",
    member: post.member,
    channel: post.channel,
    text: post.text,
    mentions: post.mentions ?? [],
  });

/** The parsed result of a tool call whose result is JSON text. */
export const toolResult = <T>(result: { content: { type: string; text: string }[] }): T =>
  JSON.parse(result.content[0].text) as T;

export { DEFAULT_SHUTDOWN_TIMEOUT_MS, fauxAssistantMessage };
