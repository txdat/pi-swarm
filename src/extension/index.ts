import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRuntime,
  ToolDefinition,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getCapabilities, setKeybindings } from "@earendil-works/pi-tui";
import {
  type BoardPost,
  detail,
  formatChars,
  formatWake,
  MAX_DELIVERED_POST_CHARS,
  MAX_POST_CHARS,
} from "../board/board-store.ts";
import {
  type AcpAgentRegistry,
  mergeAcpAgents,
  validateAcpAgents,
} from "../runtime/acp-registry.ts";
import { isWorkerSpawn } from "../runtime/spawn-context.ts";
import { createWorkerTools, type SwarmActionHandler } from "../runtime/tools.ts";
import type { SessionFactory } from "../runtime/worker-runtime.ts";
import {
  isWorkerThinkingLevel as isThinkingLevel,
  parseModelRef,
  type WorkerContextFiles,
  type WorkerExtensions,
  type WorkerSkills,
  type WorkerThinkingLevel,
} from "../runtime/worker-session.ts";
import { renderStatus, type SwarmPanelSource, snapshotOf } from "../ui/overview.ts";
import { SwarmPanel } from "../ui/panel.ts";
import { readPlan } from "../ui/plan.ts";
import { transcriptSettings } from "../ui/transcript.ts";
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, SwarmSession } from "./session.ts";
import type { WatchdogScheduler } from "./watchdog.ts";

export { DEFAULT_SHUTDOWN_TIMEOUT_MS };

export const USER_CONFIG_FILE = "pi-swarm.json";
export const COORDINATOR_WAKE_DEBOUNCE_MS = 150;
export const BOARD_TOOL_NAMES = ["post_message", "read_board", "swarm_wait"] as const;
/** The coordinator's `/swarm`-only guard: workers are already in a swarm. */
export const COORDINATOR_SWARM_GUARD =
  "Call only when the user ran `/swarm`, asked for a swarm, or one is already active; never start one on your own.";

const COORDINATOR = "coordinator";
const WIDGET_KEY = "swarm";
const STATUS_KEY = "swarm";

const COORDINATOR_GUIDELINES = [
  COORDINATOR_SWARM_GUARD,
  "Use `swarm` (`add`, `fork`, `tasks`, `models`, `model`, `kill`, `title`, `status`) to spawn and manage named workers.",
  "Coordinate through the shared board (`post_message`, `read_board`, `swarm_wait`) and mention `@name` or `@<prefix>` to wake workers.",
  "To wait for workers, end your turn: you are parked and a new turn starts when a post mentions you (`swarm_wait({ mentions_only: false })` wakes on any post). Reply to the user before ending your turn or parking. Never poll with `sleep` or repeated `read_board`; wakes are held while your turn runs. Never call `read_board` to confirm an `add` or `post_message` you just sent: its result already has `#seq`.",
  `A post over ${formatChars(MAX_POST_CHARS)} chars is stored in a note and the board shows \`@<names> read <path>\`: a note up to ${formatChars(MAX_DELIVERED_POST_CHARS)} chars addressed to you by name (or as a \`[done]\` result to its spawner) arrives inline, so open the file only for a stub that mentions you or that your current task needs.`,
  "Load the `swarm` skill (and `swarm-pane` for `<swarmDir>/plan.json`) when orchestrating multiple slices.",
];

/** Builds the coordinator's four swarm tools: the shared set plus activation on `add` and the coordinator guidelines. */
export const createCoordinatorTools = (
  actions: SwarmActionHandler,
  onAdd: (ctx: ExtensionContext) => void,
): ToolDefinition[] => {
  const [swarm, postMessage, readBoard, swarmWait] = createWorkerTools({
    caller: COORDINATOR,
    actions,
  });
  if (!swarm || !postMessage || !readBoard || !swarmWait) {
    throw new Error("the coordinator tool set is incomplete");
  }
  const activateOnAdd: ToolDefinition = {
    ...swarm,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const result = await swarm.execute(toolCallId, params, signal, onUpdate, ctx);
      if ((params as { action?: string }).action === "add") onAdd(ctx);
      return result;
    },
  };
  return [
    activateOnAdd,
    { ...postMessage, promptGuidelines: COORDINATOR_GUIDELINES },
    readBoard,
    swarmWait,
  ];
};

export interface UserSettings {
  maxLiveWorkers?: number;
  workerExtensions?: WorkerExtensions;
  workerSkills?: WorkerSkills;
  workerContextFiles?: WorkerContextFiles;
  workerThinkingLevel?: WorkerThinkingLevel;
  acpAgents?: AcpAgentRegistry;
  shutdownTimeoutMs?: number;
  watchdogIntervalMs?: number;
  showBanner?: boolean;
  debug?: boolean;
}

export interface SwarmExtensionOptions extends UserSettings {
  agentDir?: string;
  modelRuntime?: ModelRuntime;
  createSession?: SessionFactory;
  coordinatorWakeMs?: number;
  watchdog?: { scheduler?: WatchdogScheduler };
}

export interface LoadedUserSettings {
  settings: UserSettings;
  warnings: string[];
}

export interface SwarmExtensionHandle {
  current(): SwarmSession | undefined;
  activate(ctx: ExtensionContext): void;
}

const SETTING_KEYS = new Set([
  "maxLiveWorkers",
  "workerExtensions",
  "workerSkills",
  "workerContextFiles",
  "workerThinkingLevel",
  "acpAgents",
  "shutdownTimeoutMs",
  "watchdogIntervalMs",
  "showBanner",
  "debug",
]);

const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isExtensions = (v: unknown): v is WorkerExtensions =>
  v === "none" ||
  v === "load" ||
  (Array.isArray(v) && v.every((item) => typeof item === "string" && item.trim().length > 0));
const isInheritOrNone = (v: unknown): v is "none" | "inherit" => v === "none" || v === "inherit";

export const loadUserSettings = async (agentDir: string): Promise<LoadedUserSettings> => {
  let raw: string;
  try {
    raw = await readFile(path.join(agentDir, USER_CONFIG_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { settings: {}, warnings: [] };
    return {
      settings: {},
      warnings: [`${USER_CONFIG_FILE}: could not be read (${detail(error)})`],
    };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    return {
      settings: {},
      warnings: [`${USER_CONFIG_FILE}: is not valid JSON (${detail(error)})`],
    };
  }
  if (!isRecord(doc)) {
    return { settings: {}, warnings: [`${USER_CONFIG_FILE}: expected a JSON object`] };
  }
  const warnings: string[] = [];
  const settings: UserSettings = {};
  for (const key of Object.keys(doc)) {
    if (!SETTING_KEYS.has(key))
      warnings.push(`${USER_CONFIG_FILE}: ignoring "${key}": unknown key`);
  }
  const posField = (key: "maxLiveWorkers" | "shutdownTimeoutMs" | "watchdogIntervalMs"): void => {
    const value = doc[key];
    if (value === undefined) return;
    if (isPosInt(value)) settings[key] = value;
    else warnings.push(`${USER_CONFIG_FILE}: ignoring "${key}": expected a positive integer`);
  };
  posField("maxLiveWorkers");
  posField("shutdownTimeoutMs");
  posField("watchdogIntervalMs");
  if (doc.showBanner !== undefined) {
    if (typeof doc.showBanner === "boolean") settings.showBanner = doc.showBanner;
    else warnings.push(`${USER_CONFIG_FILE}: ignoring "showBanner": expected true or false`);
  }
  if (doc.debug !== undefined) {
    if (typeof doc.debug === "boolean") settings.debug = doc.debug;
    else warnings.push(`${USER_CONFIG_FILE}: ignoring "debug": expected true or false`);
  }
  if (doc.workerExtensions !== undefined) {
    if (isExtensions(doc.workerExtensions)) {
      settings.workerExtensions = Array.isArray(doc.workerExtensions)
        ? [...doc.workerExtensions]
        : doc.workerExtensions;
    } else {
      warnings.push(
        `${USER_CONFIG_FILE}: ignoring "workerExtensions": expected "load", "none", or an array of non-empty paths`,
      );
    }
  }
  const modeField = (key: "workerSkills" | "workerContextFiles"): void => {
    const value = doc[key];
    if (value === undefined) return;
    if (isInheritOrNone(value)) settings[key] = value;
    else warnings.push(`${USER_CONFIG_FILE}: ignoring "${key}": expected "inherit" or "none"`);
  };
  modeField("workerSkills");
  modeField("workerContextFiles");
  if (doc.workerThinkingLevel !== undefined) {
    if (isThinkingLevel(doc.workerThinkingLevel)) {
      settings.workerThinkingLevel = doc.workerThinkingLevel;
    } else {
      warnings.push(
        `${USER_CONFIG_FILE}: ignoring "workerThinkingLevel": expected "off", "minimal", "low", "medium", "high", or "xhigh"`,
      );
    }
  }
  if (doc.acpAgents !== undefined) {
    const validated = validateAcpAgents(doc.acpAgents);
    for (const warning of validated.warnings) {
      warnings.push(`${USER_CONFIG_FILE}: ${warning}`);
    }
    if (Object.keys(validated.agents).length > 0) settings.acpAgents = validated.agents;
  }
  return { settings, warnings };
};

export const resolveSettings = (
  explicit: SwarmExtensionOptions,
  file: UserSettings,
): UserSettings => {
  const maxLiveWorkers = isPosInt(explicit.maxLiveWorkers)
    ? explicit.maxLiveWorkers
    : file.maxLiveWorkers;
  const workerExtensions = isExtensions(explicit.workerExtensions)
    ? Array.isArray(explicit.workerExtensions)
      ? [...explicit.workerExtensions]
      : explicit.workerExtensions
    : (file.workerExtensions ?? "none");
  const workerSkills = isInheritOrNone(explicit.workerSkills)
    ? explicit.workerSkills
    : (file.workerSkills ?? "none");
  const workerContextFiles = isInheritOrNone(explicit.workerContextFiles)
    ? explicit.workerContextFiles
    : (file.workerContextFiles ?? "none");
  const workerThinkingLevel = isThinkingLevel(explicit.workerThinkingLevel)
    ? explicit.workerThinkingLevel
    : file.workerThinkingLevel;
  const shutdownTimeoutMs = isPosInt(explicit.shutdownTimeoutMs)
    ? explicit.shutdownTimeoutMs
    : file.shutdownTimeoutMs;
  const watchdogIntervalMs = isPosInt(explicit.watchdogIntervalMs)
    ? explicit.watchdogIntervalMs
    : file.watchdogIntervalMs;
  const showBanner =
    typeof explicit.showBanner === "boolean" ? explicit.showBanner : file.showBanner;
  const debug = typeof explicit.debug === "boolean" ? explicit.debug : file.debug;
  const acpAgents =
    explicit.acpAgents === undefined && file.acpAgents === undefined
      ? undefined
      : { ...file.acpAgents, ...explicit.acpAgents };
  return {
    ...(maxLiveWorkers === undefined ? {} : { maxLiveWorkers }),
    workerExtensions,
    workerSkills,
    workerContextFiles,
    ...(workerThinkingLevel === undefined ? {} : { workerThinkingLevel }),
    ...(acpAgents === undefined ? {} : { acpAgents }),
    ...(shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs }),
    ...(watchdogIntervalMs === undefined ? {} : { watchdogIntervalMs }),
    ...(showBanner === undefined ? {} : { showBanner }),
    ...(debug === undefined ? {} : { debug }),
  };
};

const modelRef = (model: ExtensionContext["model"]): string | null =>
  model === undefined ? null : `${model.provider}/${model.id}`;

/**
 * Pi extension entrypoint for `pi-swarm`: binds one `SwarmSession` per Pi session, lazily
 * activates board tools, coalesces coordinator wakes, tracks coordinator turn state in memory, and
 * enforces `quit`-only teardown with workspace pruning.
 */
export const createSwarmExtension = (
  pi: ExtensionAPI,
  options: SwarmExtensionOptions = {},
): SwarmExtensionHandle => {
  let session: SwarmSession | undefined;
  let closed = false;
  let lifecycleSeq = 0;
  interface PendingStart {
    token: number;
    close?: { discard: boolean };
  }
  const pendingStarts = new Set<PendingStart>();
  let active = false;
  let wakeBuffer: BoardPost[] = [];
  let pendingOmitted = 0;
  let pendingOpenWakes: BoardPost[] = [];
  let pendingOpenOmitted = 0;
  let pendingOpenMentionsOnly = true;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let bufferParked = false;
  /** The coordinator's current turns were started by an anything-mode park. */
  let watching = false;
  /** Whether the `/swarm` overview draws the banner; off unless configured. */
  let showBanner = false;
  /** Whether a `quit` shutdown keeps the swarm directory on disk for inspection. */
  let debug = false;
  /** A wake message was sent but `agent_start` has not yet acknowledged its turn. */
  let wakeTurnSent = false;
  let pendingCoordinatorReadSeq = 0;
  let pendingCoordinatorPreRead = 0;
  const wakeDebounceMs = options.coordinatorWakeMs ?? COORDINATOR_WAKE_DEBOUNCE_MS;

  const notifyTui = (
    ctx: ExtensionContext,
    message: string,
    type: "info" | "warning" | "error" = "warning",
  ): void => {
    if (ctx.mode !== "tui") return;
    ctx.ui.notify(message, type);
  };

  const clearTui = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setWidget(WIDGET_KEY, undefined);
    ctx.ui.setStatus(STATUS_KEY, undefined);
  };

  const clearWakeTimer = (): void => {
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    if (bufferParked) {
      bufferParked = false;
      session?.board.unregisterWait(COORDINATOR);
    }
    wakeBuffer = [];
    pendingOmitted = 0;
    pendingOpenWakes = [];
    pendingOpenOmitted = 0;
    pendingOpenMentionsOnly = true;
    watching = false;
    wakeTurnSent = false;
    pendingCoordinatorReadSeq = 0;
    pendingCoordinatorPreRead = 0;
  };

  const sendCoordinatorWake = (
    bound: SwarmSession,
    readSeq: number,
    posts: readonly BoardPost[],
    omitted: number,
  ): void => {
    const highest = posts.reduce((max, post) => Math.max(max, post.seq), 0);
    if (!wakeTurnSent) pendingCoordinatorPreRead = readSeq;
    pendingCoordinatorReadSeq = Math.max(pendingCoordinatorReadSeq, highest);
    wakeTurnSent = true;
    if (highest > 0 && omitted > 0) {
      bound.board.advanceReadSeq(COORDINATOR, highest);
    } else if (highest > 0) {
      const seen = new Set(posts.map((post) => post.seq));
      bound.board.advanceReadUntilMention(COORDINATOR, highest, seen);
      bound.board.markDelivered(COORDINATOR, seen);
    }
    const wake = formatWake(posts, omitted, (kept) =>
      bound.board.expandForDelivery(COORDINATOR, kept),
    );
    pi.sendMessage(
      {
        customType: "swarm_wake",
        content: wake.content,
        display: true,
        details: { posts: wake.posts },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  };

  const flushCoordinatorWake = (): void => {
    wakeTimer = undefined;
    const bound = session;
    if (closed || bound === undefined || wakeBuffer.length === 0) {
      wakeBuffer = [];
      pendingOmitted = 0;
      return;
    }
    const readSeq = bound.board.counters(COORDINATOR).readSeq;
    const posts = wakeBuffer
      .splice(0, wakeBuffer.length)
      .filter((post) => post.seq > readSeq && !bound.board.isDelivered(COORDINATOR, post.seq));
    const omitted = pendingOmitted;
    pendingOmitted = 0;
    if (posts.length === 0) return;
    // Keep the buffer park armed until `agent_start` transitions coordinator to `"working"` so
    // any `@coordinator` post arriving between sendMessage and `agent_start` is never dropped.
    sendCoordinatorWake(bound, readSeq, posts, omitted);
  };

  const queueCoordinatorWake = (
    posts: readonly BoardPost[],
    omitted = 0,
    mentionsOnly?: boolean,
  ): void => {
    const bound = session;
    if (closed || bound === undefined || posts.length === 0) return;
    wakeBuffer.push(...posts);
    if (omitted > 0) pendingOmitted += omitted;
    if (mentionsOnly === false) watching = true;
    // While coordinator is actively working, hold wakes until `agent_settled` so posts read
    // mid-turn via `read_board`/`swarm_wait` do not replay as redundant follow-up turns.
    if (bound.roster.get(COORDINATOR)?.state === "working") return;
    const parkMentionsOnly =
      bound.board.parkState(COORDINATOR)?.mentionsOnly ?? mentionsOnly ?? true;
    const highest = posts.reduce((max, post) => Math.max(max, post.seq), 0);
    bound.board.park(COORDINATOR, highest, parkMentionsOnly);
    bufferParked = true;
    if (wakeTimer !== undefined) clearTimeout(wakeTimer);
    wakeTimer = setTimeout(flushCoordinatorWake, wakeDebounceMs);
    wakeTimer.unref?.();
  };

  const syncCoordinatorModel = async (
    ctx: ExtensionContext,
    bound: SwarmSession,
    ref: string | null,
  ): Promise<void> => {
    const row = bound.roster.members().find((member) => member.name === COORDINATOR);
    if (row?.model === ref) return;
    try {
      await bound.roster.update(COORDINATOR, { model: ref });
    } catch (error) {
      notifyTui(
        ctx,
        `pi-swarm: the coordinator's model could not be recorded: ${detail(error)}`,
        "error",
      );
    }
  };

  // Board tools stay active whether or not a swarm runs: toggling them changes the request's tool
  // list, which drops the provider's cached prompt prefix on every model.
  const applyActive = (): void => {
    const active = pi.getActiveTools();
    const wanted = ["swarm", ...BOARD_TOOL_NAMES];
    if (wanted.every((name) => active.includes(name))) return;
    pi.setActiveTools([...new Set([...active, ...wanted])]);
  };

  const panelSource = (bound: SwarmSession, cwd: string): SwarmPanelSource => ({
    title: () => bound.roster.title,
    members: () => bound.roster.members(),
    posts: (limit) => bound.board.recentPosts(limit),
    plan: () => readPlan(path.join(bound.swarmDir, "plan.json")),
    planFile: path.join(bound.swarmDir, "plan.json"),
    watch: (listener) => bound.watch(listener),
    baseDir: cwd,
    transcript: (name) => bound.runtime.transcript(name),
    liveSessionId: (name) => bound.runtime.liveSessionId(name),
    observe: (name, listener) => bound.runtime.observe(name, listener),
    sessionFile: (name) => bound.runtime.sessionFile(name),
  });

  const mountTui = (ctx: ExtensionContext, bound: SwarmSession): void => {
    if (ctx.mode !== "tui") return;
    const source = panelSource(bound, ctx.cwd);
    ctx.ui.setWidget(WIDGET_KEY, (tui) => {
      const panel = new SwarmPanel(source, {
        compact: true,
        tui,
        onStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
        hyperlinks: getCapabilities().hyperlinks,
      });
      void panel.refresh();
      return panel;
    });
    ctx.ui.setStatus(STATUS_KEY, renderStatus(snapshotOf(source)));
  };

  const openOverlay = async (ctx: ExtensionContext, bound: SwarmSession): Promise<void> => {
    const source = panelSource(bound, ctx.cwd);
    await ctx.ui.custom(
      (tui, theme, keybindings, done) => {
        // The extension can resolve its own copy of pi-tui, whose global keybindings Pi never sets;
        // Pi's tool renderers read their expand hint from there, so hand them the host's bindings.
        setKeybindings(keybindings);
        const panel = new SwarmPanel(source, {
          compact: false,
          fill: true,
          paint: theme,
          tui,
          keybindings,
          settings: transcriptSettings(pi.getSettings()),
          banner: showBanner,
          done,
          onStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
          hyperlinks: getCapabilities().hyperlinks,
        });
        void panel.refresh().then(() => tui.requestRender());
        return panel;
      },
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
      },
    );
  };

  const setActive = (ctx: ExtensionContext, value: boolean): void => {
    const changed = active !== value;
    active = value;
    applyActive();
    if (session !== undefined) {
      if (value) session.watchdog.start();
      else session.watchdog.stop();
    }
    if (!changed) return;
    if (value && session !== undefined) mountTui(ctx, session);
    else clearTui(ctx);
  };

  const register = (bound: SwarmSession): void => {
    for (const tool of createCoordinatorTools(bound.actions, (ctx) => setActive(ctx, true))) {
      pi.registerTool(tool);
    }
  };

  const dispatchGoal = (goal: string, ctx: ExtensionContext): void => {
    pi.sendUserMessage(goal, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
  };

  pi.registerCommand("swarm", {
    description: "Activate swarm mode or open the swarm overview",
    handler: async (args, ctx) => {
      const bound = session;
      if (bound === undefined) {
        notifyTui(ctx, "pi-swarm: no swarm session is bound", "error");
        return;
      }
      if (!active) {
        setActive(ctx, true);
        if (args.trim() !== "") dispatchGoal(args.trim(), ctx);
        else notifyTui(ctx, "swarm mode is active", "info");
        return;
      }
      if (args.trim() !== "") {
        dispatchGoal(args.trim(), ctx);
        return;
      }
      if (ctx.mode !== "tui") return;
      await openOverlay(ctx, bound);
    },
  });

  pi.registerShortcut("alt+s", {
    description: "Open the swarm overview",
    handler: async (ctx) => {
      const bound = session;
      if (!active || bound === undefined || ctx.mode !== "tui") return;
      await openOverlay(ctx, bound);
    },
  });

  pi.on("agent_start", async () => {
    const bound = session;
    if (bound === undefined) return;
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    if (bufferParked) {
      bufferParked = false;
      bound.board.unregisterWait(COORDINATOR);
    }
    wakeTurnSent = false;
    pendingCoordinatorReadSeq = 0;
    pendingCoordinatorPreRead = 0;
    bound.setCoordinatorState("working");
  });

  pi.on("agent_settled", () => {
    const bound = session;
    if (bound === undefined) return;
    // Any wake sent before this settle has been handled by a real turn.
    wakeTurnSent = false;
    pendingCoordinatorReadSeq = 0;
    pendingCoordinatorPreRead = 0;
    bound.setCoordinatorState("waiting");
    if (!active) {
      clearWakeTimer();
      return;
    }
    bound.parkCoordinator();
    const readSeq = bound.board.counters(COORDINATOR).readSeq;
    const unread = wakeBuffer
      .splice(0, wakeBuffer.length)
      .filter((post) => post.seq > readSeq && !bound.board.isDelivered(COORDINATOR, post.seq));
    let omitted = pendingOmitted;
    pendingOmitted = 0;
    // The same debt as a worker's: what was posted during an anything-park's turn.
    if (watching) {
      const queued = new Set(unread.map((post) => post.seq));
      unread.push(
        ...bound.board.fromOthers(COORDINATOR, readSeq).filter((post) => !queued.has(post.seq)),
      );
      unread.sort((left, right) => left.seq - right.seq);
      // As for a worker: the capped-out posts are back in the list, to be counted once.
      omitted = 0;
    }
    watching = watching && unread.length > 0;
    if (unread.length === 0) return;
    bufferParked = true;
    sendCoordinatorWake(bound, readSeq, unread, omitted);
  });

  pi.on("model_select", async (event, ctx) => {
    const bound = session;
    if (bound === undefined) return;
    await syncCoordinatorModel(ctx, bound, modelRef(event.model));
  });

  pi.on("session_start", async (_event, ctx) => {
    const pendingStart: PendingStart = { token: ++lifecycleSeq };
    pendingStarts.add(pendingStart);
    closed = false;
    active = false;
    clearWakeTimer();
    const previous = session;
    if (previous !== undefined) {
      session = undefined;
      await previous.close({ discard: false }).catch(() => undefined);
    }
    let opened: SwarmSession | undefined;
    try {
      const agentDir = options.agentDir ?? getAgentDir();
      const user = await loadUserSettings(agentDir);
      for (const warning of user.warnings) notifyTui(ctx, `pi-swarm: ${warning}`, "warning");
      const settings = resolveSettings(options, user.settings);
      showBanner = settings.showBanner ?? false;
      debug = settings.debug ?? false;
      const bound = await SwarmSession.open({
        agentDir,
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        coordinatorSessionFile: () => ctx.sessionManager.getSessionFile(),
        availableModels: () =>
          ctx.modelRegistry.getAvailable().map((model) => ({
            provider: model.provider,
            id: model.id,
          })),
        allModels: () =>
          ctx.modelRegistry.getAll().map((model) => ({ provider: model.provider, id: model.id })),
        scopedModels: () =>
          ctx.scopedModels.map((entry) => ({
            provider: entry.model.provider,
            id: entry.model.id,
          })),
        coordinatorModel: modelRef(ctx.model),
        setCoordinatorModel: async (ref) => {
          const parsed = parseModelRef(ref, (provider, id) => ctx.modelRegistry.find(provider, id));
          if (parsed === undefined || !(await pi.setModel(parsed.model))) return false;
          if (parsed.thinkingLevel !== undefined) pi.setThinkingLevel(parsed.thinkingLevel);
          return true;
        },
        ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
        ...(options.createSession === undefined ? {} : { createSession: options.createSession }),
        ...(settings.workerExtensions === undefined
          ? {}
          : { workerExtensions: settings.workerExtensions }),
        ...(settings.workerSkills === undefined ? {} : { workerSkills: settings.workerSkills }),
        ...(settings.workerContextFiles === undefined
          ? {}
          : { workerContextFiles: settings.workerContextFiles }),
        ...(settings.workerThinkingLevel === undefined
          ? {}
          : { workerThinkingLevel: settings.workerThinkingLevel }),
        ...(settings.acpAgents === undefined
          ? {}
          : { acpAgents: mergeAcpAgents(settings.acpAgents) }),
        ...(settings.watchdogIntervalMs === undefined
          ? {}
          : { watchdogIntervalMs: settings.watchdogIntervalMs }),
        ...(options.watchdog?.scheduler === undefined
          ? {}
          : { watchdogScheduler: options.watchdog.scheduler }),
        ...(settings.maxLiveWorkers === undefined
          ? {}
          : { maxLiveWorkers: settings.maxLiveWorkers }),
        shutdownTimeoutMs: settings.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
        ...(typeof pi.appendUsage === "function"
          ? { recordUsage: (record: UsageRecord) => pi.appendUsage(record) }
          : {}),
        notify: (message, type) => notifyTui(ctx, message, type),
        endCoordinatorCatchUp: () => {
          watching = false;
        },
        wakeCoordinator: (posts, omitted = 0, mentionsOnly = true) => {
          if (session === undefined) {
            pendingOpenWakes.push(...posts);
            if (omitted > 0) pendingOpenOmitted += omitted;
            pendingOpenMentionsOnly = pendingOpenMentionsOnly && mentionsOnly;
            return;
          }
          queueCoordinatorWake(posts, omitted, mentionsOnly);
        },
      });
      opened = bound;
      if (pendingStart.close !== undefined || pendingStart.token !== lifecycleSeq) {
        // A shutdown or a newer start superseded this open: release it instead of binding it.
        const discard = pendingStart.close?.discard ?? false;
        opened = undefined;
        await bound.close({ discard });
        return;
      }
      session = bound;
      opened = undefined;
      register(bound);
      await syncCoordinatorModel(ctx, bound, modelRef(ctx.model));
      if (pendingStart.close !== undefined || pendingStart.token !== lifecycleSeq) return;
      setActive(ctx, bound.active);
      if (pendingOpenWakes.length > 0) {
        const omitted = pendingOpenOmitted;
        const mentionsOnly = pendingOpenMentionsOnly;
        pendingOpenOmitted = 0;
        pendingOpenMentionsOnly = true;
        queueCoordinatorWake(
          pendingOpenWakes.splice(0, pendingOpenWakes.length),
          omitted,
          mentionsOnly,
        );
      }
    } catch (error) {
      const current = pendingStart.token === lifecycleSeq;
      if (current) {
        clearWakeTimer();
        const bound = session;
        session = undefined;
        active = false;
        await bound?.close().catch(() => undefined);
      }
      // A half-bound session still holds the swarm directory, which would refuse every later start.
      await opened?.close().catch(() => undefined);
      if (current) {
        notifyTui(ctx, `pi-swarm: the swarm could not be restored: ${detail(error)}`, "error");
      }
    } finally {
      pendingStarts.delete(pendingStart);
    }
  });

  const close = async (ctx: ExtensionContext, discard: boolean): Promise<void> => {
    if (closed && session === undefined && pendingStarts.size === 0) return;
    closed = true;
    active = false;
    lifecycleSeq += 1;
    for (const pending of pendingStarts) {
      if (pending.close === undefined) pending.close = { discard };
      else pending.close.discard ||= discard;
    }
    const bound = session;
    // Anything mode survives a reload: a buffered wake or a watching turn re-parks at the cursor,
    // so the restore replays what the coordinator has not been handed yet.
    const anything = watching || bound?.board.parkState(COORDINATOR)?.mentionsOnly === false;
    const unacked = wakeTurnSent && pendingCoordinatorReadSeq > 0;
    const preRead = pendingCoordinatorPreRead;
    clearWakeTimer();
    session = undefined;
    if (bound !== undefined) {
      if (!discard && unacked) {
        // The wake turn never started: rewind the cursor and park so reload delivers it again.
        bound.board.rewindReadSeq(COORDINATOR, preRead);
      }
      if (!discard && anything) {
        bound.board.park(COORDINATOR, bound.board.counters(COORDINATOR).readSeq, false);
      } else if (!discard && unacked) {
        bound.board.park(COORDINATOR, bound.board.counters(COORDINATOR).readSeq, true);
      }
      await bound.close({ discard });
    }
    clearTui(ctx);
  };

  pi.on("session_shutdown", async (event, ctx) => close(ctx, event.reason === "quit" && !debug));

  return {
    current: () => session,
    activate: (ctx) => setActive(ctx, true),
  };
};

export default (pi: ExtensionAPI): void => {
  if (isWorkerSpawn()) return;
  createSwarmExtension(pi);
};
