import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRuntime,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { BoardPost } from "../board/board-store.ts";
import { createWorkerTools } from "../runtime/tools.ts";
import type { SessionFactory } from "../runtime/worker-runtime.ts";
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, SwarmSession } from "./session.ts";

export { DEFAULT_SHUTDOWN_TIMEOUT_MS };

const COORDINATOR = "coordinator";
const WIDGET_KEY = "swarm";
const STATUS_KEY = "swarm";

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
  /** Whether worker sessions load the host's other extensions; defaults to `"load"`. */
  workerExtensions?: "load" | "none";
  /** The shutdown grace deadline in milliseconds; defaults to `DEFAULT_SHUTDOWN_TIMEOUT_MS`. */
  shutdownTimeoutMs?: number;
}

/** What a later `/swarm` command reads and toggles for the current host instance. */
export interface SwarmExtensionHandle {
  /** The session bound to this host, or `undefined` when binding failed or teardown began. */
  current(): SwarmSession | undefined;
  /** Turn the board tools on for the current host, the `/swarm` activation path. */
  activate(ctx: ExtensionContext): void;
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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
   * Apply swarm mode to the host's active set. The three board tools are the only names this owns;
   * every other tool, built in or registered by another extension, is preserved as it was.
   */
  const applyActive = (active: boolean): void => {
    const board = new Set<string>(BOARD_TOOL_NAMES);
    const kept = pi.getActiveTools().filter((name) => !board.has(name));
    pi.setActiveTools([...new Set([...kept, "swarm", ...(active ? BOARD_TOOL_NAMES : [])])]);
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
        if ((params as { action?: string }).action === "add") applyActive(true);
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

  pi.on("session_start", async (_event, ctx) => {
    closed = false;
    try {
      const bound = await SwarmSession.open({
        agentDir: options.agentDir ?? getAgentDir(),
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: ctx.sessionManager.getSessionFile(),
        availableModels: () =>
          ctx.modelRegistry.getAvailable().map((model) => ({
            provider: model.provider,
            id: model.id,
          })),
        allModels: () =>
          ctx.modelRegistry.getAll().map((model) => ({ provider: model.provider, id: model.id })),
        coordinatorModel: ctx.model === undefined ? null : `${ctx.model.provider}/${ctx.model.id}`,
        setCoordinatorModel: async (ref) => {
          const slash = ref.indexOf("/");
          if (slash <= 0 || slash === ref.length - 1) return false;
          const model = ctx.modelRegistry.find(ref.slice(0, slash), ref.slice(slash + 1));
          return model === undefined ? false : pi.setModel(model);
        },
        ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
        ...(options.createSession === undefined ? {} : { createSession: options.createSession }),
        ...(options.workerExtensions === undefined
          ? {}
          : { workerExtensions: options.workerExtensions }),
        shutdownTimeoutMs: options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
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
      applyActive(bound.active);
    } catch (error) {
      // A swarm is optional for the host session: one that cannot bind must not stop Pi from
      // booting, so the failure is reported where it can be shown and the session stays unbound.
      session = undefined;
      notifyTui(ctx, `pi-swarm: the swarm could not be restored: ${detail(error)}`, "error");
    }
  });

  const close = async (ctx: ExtensionContext): Promise<void> => {
    if (closed) return;
    closed = true;
    const bound = session;
    session = undefined;
    if (bound !== undefined) await bound.close();
    clearTui(ctx);
  };

  // Pi tears the session runtime down after either event, so both run the same idempotent close;
  // the second call does nothing, which keeps a switch from aborting a worker twice.
  pi.on("session_before_switch", async (_event, ctx) => close(ctx));
  pi.on("session_shutdown", async (_event, ctx) => close(ctx));

  return {
    current: () => session,
    activate: (_ctx) => applyActive(true),
  };
};

export default (pi: ExtensionAPI): void => {
  createSwarmExtension(pi);
};
