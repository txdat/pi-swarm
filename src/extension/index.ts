import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRuntime,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import type { BoardPost } from "../board/board-store.ts";
import { isWorkerSpawn } from "../runtime/spawn-context.ts";
import { createWorkerTools } from "../runtime/tools.ts";
import type { SessionFactory } from "../runtime/worker-runtime.ts";
import type { WorkerExtensions } from "../runtime/worker-session.ts";
import { renderStatus, type SwarmPanelSource, snapshotOf } from "../ui/overview.ts";
import { SwarmPanel } from "../ui/panel.ts";
import { readPlan } from "../ui/plan.ts";
import { loadUserSettings, resolveSettings } from "./config.ts";
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, SwarmSession } from "./session.ts";
import type { WatchdogScheduler } from "./watchdog.ts";

export { DEFAULT_SHUTDOWN_TIMEOUT_MS };

const COORDINATOR = "coordinator";
const WIDGET_KEY = "swarm";
const STATUS_KEY = "swarm";

/** The one-turn brief `/swarm` hands the coordinator before it plans any work. */
const COORDINATOR_GUIDANCE = [
  "Swarm mode is active.",
  "Start work with the `swarm` tool: `add` a named worker with a brief, or use `fork`, `tasks`,",
  "`channels`, `role`, `models`, `model`, `kill`, and `title` to manage them.",
  "Coordinate through the shared board: `post_message` to post, `read_board` to read, and",
  "`swarm_wait` to park until an @mention wakes you. Mention a worker as `@name` to wake it.",
].join(" ");

/** The tools that stay inactive until a swarm starts, so a plain Pi session carries no board clutter. */
export const BOARD_TOOL_NAMES = ["post_message", "read_board", "swarm_wait"] as const;

/** The seams a host or a test can replace; production uses every default. */
export interface SwarmExtensionOptions {
  /** The Pi agent directory; defaults to `getAgentDir()`. */
  agentDir?: string;
  /** The streaming runtime worker sessions use; opened from `agentDir` when omitted. */
  modelRuntime?: ModelRuntime;
  /** Creates a worker's session; defaults to the real `createAgentSession`. */
  createSession?: SessionFactory;
  /**
   * How worker sessions load extensions: `"load"` every extension the host would discover (the
   * default), `"none"`, or exactly the files an array of paths names. See `WorkerExtensions`.
   */
  workerExtensions?: WorkerExtensions;
  /** The shutdown grace deadline in milliseconds; defaults to `DEFAULT_SHUTDOWN_TIMEOUT_MS`. */
  shutdownTimeoutMs?: number;
  /** The live workers one swarm may hold at once; defaults to 8. */
  maxLiveWorkers?: number;
  /**
   * How long a worker may stay `waiting` before its session is disposed and the member is moved to
   * `stopped`, freeing its live-worker slot and keeping its conversation for a later mention; in
   * milliseconds, where `0` and an absent value both mean never, which is the default.
   */
  idleTimeoutMs?: number;
  /** The stall watchdog's interval and timer seam; defaults leave the production values. */
  watchdog?: { intervalMs?: number; scheduler?: WatchdogScheduler };
}

/** What a later `/swarm` command reads and toggles for the current host instance. */
export interface SwarmExtensionHandle {
  /** The session bound to this host, or `undefined` when binding failed or teardown began. */
  current(): SwarmSession | undefined;
  /** Turn the board tools on for the current host, the `/swarm` activation path. */
  activate(ctx: ExtensionContext): void;
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The roster's ref for a host model: `provider/id`, or `null` when the host is using none. */
const modelRef = (model: ExtensionContext["model"]): string | null =>
  model === undefined ? null : `${model.provider}/${model.id}`;

/** One board post as a wake line, so a woken member knows which post reached it. */
const wakeText = (post: BoardPost): string =>
  `#${post.seq} ${post.member} in ${post.channel}: ${post.text}`;

/**
 * The pi-swarm extension: one `SwarmSession` per Pi session, the coordinator's four tools, lazy
 * board-tool activation, coordinator wake delivery, and teardown within a grace deadline. Every UI
 * call goes through the TUI guard, so `rpc`/`json`/`print` hosts run the same tools without any of
 * the terminal surface.
 */
export const createSwarmExtension = (
  pi: ExtensionAPI,
  options: SwarmExtensionOptions = {},
): SwarmExtensionHandle => {
  let session: SwarmSession | undefined;
  let closed = false;
  // Swarm mode is in memory only: `session_start` still derives it from the roster, but a first
  // `/swarm` with no worker yet must not look inactive on the next invocation.
  let active = false;
  let guidancePending = false;

  /** The only place an extension UI call is allowed: a terminal host. */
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

  /**
   * Keep the coordinator's roster row on the host's model. `add` without `model` and `status` both
   * read that row, so the row itself has to move, and only a failed write leaves it behind.
   */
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
      // The host's model switch already happened, and the store applies a change only after its
      // write is durable, so the row keeps its previous model. Reporting it instead of rethrowing
      // keeps a roster write failure from breaking the host event that carried the new model; the
      // next model_select or session_start syncs again.
      notifyTui(
        ctx,
        `pi-swarm: the coordinator's model could not be recorded: ${detail(error)}`,
        "error",
      );
    }
  };

  /**
   * Apply swarm mode to the host's active set. The three board tools are the only names this owns;
   * every other tool, built in or registered by another extension, is preserved as it was.
   */
  const applyActive = (value: boolean): void => {
    const board = new Set<string>(BOARD_TOOL_NAMES);
    const kept = pi.getActiveTools().filter((name) => !board.has(name));
    pi.setActiveTools([...new Set([...kept, "swarm", ...(value ? BOARD_TOOL_NAMES : [])])]);
  };

  /** Everything the widget and the overlay read from the bound swarm. */
  const panelSource = (bound: SwarmSession, cwd: string): SwarmPanelSource => ({
    title: () => bound.roster.title,
    members: () => bound.roster.members(),
    posts: (limit) => bound.board.recentPosts(COORDINATOR, limit),
    plan: () => readPlan(path.join(bound.swarmDir, "plan.json")),
    planFile: path.join(bound.swarmDir, "plan.json"),
    // A live member's conversation already sits in memory, so the panel is handed the session itself
    // and never opens that file; only a stopped member's persisted file is read, from its tail.
    transcript: (name) => {
      const live = bound.runtime.liveTranscript(name);
      if (live !== undefined) return { kind: "live", entries: live };
      const file = bound.runtime.sessionFile(name);
      return file === undefined ? undefined : { kind: "file", file };
    },
    watch: (listener) => bound.watch(listener),
    baseDir: cwd,
  });

  /** The overlay's kill action: the orchestrator answers for the coordinator, as its tools do. */
  const killMember = async (bound: SwarmSession, name: string): Promise<string> => {
    await bound.orchestrator.kill(COORDINATOR, name);
    return `killed ${name}`;
  };

  /** Mount the compact widget and footer status; one panel owns the live refresh per mount. */
  const mountTui = (ctx: ExtensionContext, bound: SwarmSession): void => {
    if (ctx.mode !== "tui") return;
    const source = panelSource(bound, ctx.cwd);
    ctx.ui.setWidget(WIDGET_KEY, (tui) => {
      const panel = new SwarmPanel(source, {
        compact: true,
        tui,
        onStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
        hyperlinks: getCapabilities().hyperlinks,
        onKill: (name) => killMember(bound, name),
      });
      void panel.refresh();
      return panel;
    });
    ctx.ui.setStatus(STATUS_KEY, renderStatus(snapshotOf(source)));
  };

  /** The overlay fills the terminal so the transcript behind it never shows through. */
  const openOverlay = async (ctx: ExtensionContext, bound: SwarmSession): Promise<void> => {
    const source = panelSource(bound, ctx.cwd);
    await ctx.ui.custom(
      (tui, theme, _keybindings, done) =>
        new SwarmPanel(source, {
          compact: false,
          fill: true,
          paint: theme,
          tui,
          done,
          onStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
          hyperlinks: getCapabilities().hyperlinks,
          onKill: (name) => killMember(bound, name),
        }),
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
      },
    );
  };

  /** The one activation toggle: tools, the in-memory flag, and the TUI mount move together. */
  const setActive = (ctx: ExtensionContext, value: boolean): void => {
    const changed = active !== value;
    active = value;
    applyActive(value);
    // The watchdog runs exactly while swarm mode does, so a swarm whose tools are off never wakes a
    // monitor for a coordinator that never entered swarm mode.
    if (session !== undefined) {
      if (value) session.watchdog.start();
      else session.watchdog.stop();
    }
    if (!changed) return;
    if (value && session !== undefined) mountTui(ctx, session);
    else clearTui(ctx);
  };

  const register = (bound: SwarmSession): void => {
    const tools = createWorkerTools({
      caller: COORDINATOR,
      orchestrator: bound.orchestrator,
      runtime: bound.runtime,
    });
    const [swarm, postMessage, readBoard, swarmWait] = tools;
    if (
      swarm === undefined ||
      postMessage === undefined ||
      readBoard === undefined ||
      swarmWait === undefined
    ) {
      throw new Error("the coordinator tool set is incomplete");
    }
    // Only a swarm that starts has board tools to use. A successful `add` is the one tool action
    // that starts one; a rejected `add` never reaches the activation below.
    const activateOnAdd: ToolDefinition = {
      ...swarm,
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const result = await swarm.execute(toolCallId, params, signal, onUpdate, ctx);
        if ((params as { action?: string }).action === "add") setActive(ctx, true);
        return result;
      },
    };
    pi.registerTool(activateOnAdd);
    // The board tools register inactive, so a reload that restores an inactive swarm leaves them
    // out of the model's tool set; a restored active swarm is turned back on after registration.
    pi.registerTool({ ...postMessage, defaultActive: false });
    pi.registerTool({ ...readBoard, defaultActive: false });
    pi.registerTool({ ...swarmWait, defaultActive: false });
  };

  /**
   * Hand the coordinator the goal `/swarm <goal>` carried. A streaming host queues it as a
   * follow-up so the goal reaches the turn that is already running instead of being rejected.
   */
  const dispatchGoal = (goal: string, ctx: ExtensionContext): void => {
    pi.sendUserMessage(goal, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
  };

  // A command lives for the whole host, while the swarm it targets is bound per session; the
  // handler reads the current binding on each invocation.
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
        guidancePending = true;
        // A goal given at activation is the coordinator's first turn, so swarm mode cannot look
        // silently entered; an already active swarm keeps its widget and overlay behavior.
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

  // A shortcut is a second way into the same overlay, never a second activation path: it needs a
  // bound, active swarm and a terminal, and stays silent otherwise.
  pi.registerShortcut("alt+s", {
    description: "Open the swarm overview",
    handler: async (ctx) => {
      const bound = session;
      if (!active || bound === undefined || ctx.mode !== "tui") return;
      await openOverlay(ctx, bound);
    },
  });

  // One activation, one brief: the next turn learns the board contract, then the flag clears so
  // a later turn is not handed the same instructions again.
  pi.on("before_agent_start", async () => {
    if (!guidancePending) return;
    guidancePending = false;
    return {
      message: {
        customType: "swarm_guidance",
        content: COORDINATOR_GUIDANCE,
        display: false,
      },
    };
  });

  // Ending a turn parks the coordinator, as it parks in `agy`: the next `@mention` wakes it with
  // no `swarm_wait` of its own. A subscription already in place stays, so an explicit
  // `swarm_wait({ since, mentions_only: false })` keeps its own park point and mentions choice.
  pi.on("agent_settled", async (_event, ctx) => {
    const bound = session;
    if (bound === undefined || !active) return;
    try {
      await bound.parkCoordinator();
    } catch (error) {
      notifyTui(ctx, `pi-swarm: the coordinator could not be parked: ${detail(error)}`, "error");
    }
  });

  // The host owns its model, so the coordinator's roster row follows it. This is how a `swarm(add)`
  // without `model` and a `status` see the model the host is actually using.
  pi.on("model_select", async (event, ctx) => {
    const bound = session;
    if (bound === undefined) return;
    await syncCoordinatorModel(ctx, bound, modelRef(event.model));
  });

  pi.on("session_start", async (_event, ctx) => {
    closed = false;
    active = false;
    guidancePending = false;
    try {
      const agentDir = options.agentDir ?? getAgentDir();
      // The user's file is read at each session start, so `/reload` picks up an edit, and a value
      // this host passed explicitly still wins over it field by field.
      const user = await loadUserSettings(agentDir);
      for (const warning of user.warnings) notifyTui(ctx, `pi-swarm: ${warning}`, "warning");
      const settings = resolveSettings(options, user.settings);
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
        // Pi resolves `--models`/`enabledModels` into `ctx.scopedModels` and leaves it empty when the
        // session scopes nothing, so an empty list is what tells the swarm the session is unscoped.
        scopedModels: () =>
          ctx.scopedModels.map((entry) => ({
            provider: entry.model.provider,
            id: entry.model.id,
          })),
        coordinatorModel: modelRef(ctx.model),
        setCoordinatorModel: async (ref) => {
          const slash = ref.indexOf("/");
          if (slash <= 0 || slash === ref.length - 1) return false;
          const model = ctx.modelRegistry.find(ref.slice(0, slash), ref.slice(slash + 1));
          return model === undefined ? false : pi.setModel(model);
        },
        ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
        ...(options.createSession === undefined ? {} : { createSession: options.createSession }),
        ...(settings.workerExtensions === undefined
          ? {}
          : { workerExtensions: settings.workerExtensions }),
        ...(settings.watchdogIntervalMs === undefined
          ? {}
          : { watchdogIntervalMs: settings.watchdogIntervalMs }),
        ...(options.watchdog?.scheduler === undefined
          ? {}
          : { watchdogScheduler: options.watchdog.scheduler }),
        ...(settings.maxLiveWorkers === undefined
          ? {}
          : { maxLiveWorkers: settings.maxLiveWorkers }),
        ...(settings.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: settings.idleTimeoutMs }),
        shutdownTimeoutMs: settings.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
        notify: (message, type) => notifyTui(ctx, message, type),
        wakeCoordinator: (posts) =>
          pi.sendMessage(
            {
              customType: "swarm_wake",
              content: posts.map(wakeText).join("\n"),
              display: true,
              details: { posts },
            },
            { triggerTurn: true, deliverAs: "followUp" },
          ),
      });
      session = bound;
      register(bound);
      // `RosterStore.open` keeps a persisted coordinator row, so a resumed swarm would otherwise
      // keep the model a previous run recorded even though the host is using another one now.
      await syncCoordinatorModel(ctx, bound, modelRef(ctx.model));
      setActive(ctx, bound.active);
    } catch (error) {
      // A swarm is optional for the host session: one that cannot bind must not stop Pi from
      // booting, so the failure is reported where it can be shown and the session stays unbound.
      session = undefined;
      active = false;
      notifyTui(ctx, `pi-swarm: the swarm could not be restored: ${detail(error)}`, "error");
    }
  });

  const close = async (ctx: ExtensionContext, discard: boolean): Promise<void> => {
    if (closed) return;
    closed = true;
    active = false;
    guidancePending = false;
    const bound = session;
    session = undefined;
    if (bound !== undefined) {
      await bound.close();
      // The state goes last, and only for a quit: `close` has already shut the board handle, and
      // every other reason is a reload or a switch whose next `session_start` reads it back.
      if (discard) await bound.discard();
    }
    clearTui(ctx);
  };

  // Pi tears the session runtime down after either event, so both run the same idempotent close;
  // the second call does nothing, which keeps a switch from aborting a worker twice. Only a quit
  // removes the state, because it is the one reason that means the process is ending: a reload,
  // `new`, `resume`, and `fork` all leave a `session_start` in this process to read it.
  pi.on("session_before_switch", async (_event, ctx) => close(ctx, false));
  pi.on("session_shutdown", async (event, ctx) => close(ctx, event.reason === "quit"));

  return {
    current: () => session,
    activate: (ctx) => setActive(ctx, true),
  };
};

export default (pi: ExtensionAPI): void => {
  // A worker session that loads the host's extensions re-enters this package in the worker's own
  // cwd, so mounting a coordinator there would nest a swarm inside its own worker. The spawn
  // context is the one signal every copy of this module reads, and nothing may be registered
  // before this check: tools, the /swarm command, and the lifecycle hooks all belong to the host.
  if (isWorkerSpawn()) return;
  createSwarmExtension(pi);
};
