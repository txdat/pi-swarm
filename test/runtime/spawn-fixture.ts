import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  createAgentSession,
  ModelRuntime,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type BoardPost, BoardStore, type PostInput } from "../../src/board/board-store.ts";
import { SwarmOrchestrator } from "../../src/runtime/orchestrator.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import { createWorkerTools } from "../../src/runtime/tools.ts";
import { WorkerRuntime } from "../../src/runtime/worker-runtime.ts";
import { WorkspaceManager } from "../../src/workspace/workspace-manager.ts";

export interface SpawnSessionRequest {
  name: string;
  options: CreateAgentSessionOptions;
}

export interface SpawnHarnessOptions {
  /** Replaces the real `createAgentSession` call; the default records the session and calls it. */
  createSession?: (request: SpawnSessionRequest) => Promise<CreateAgentSessionResult>;
  /**
   * Awaited inside the recorded session creation, before the real session exists: the window a
   * batch is mid-spawn in. A test holds it to observe a batch's concurrency, or throws from it to
   * fail exactly one name's session the way the SDK would.
   */
  beforeSession?: (name: string) => Promise<void> | void;
  workerExtensions?: "load" | "none";
  /**
   * The host session's own file, as the Pi extension reports it; `undefined` stands for
   * `--no-session`. Absent stands in for a host that never attached its session to the orchestrator.
   */
  coordinatorSessionFile?: () => string | undefined;
  /** Answers a coordinator model switch the way `pi.setModel` does; `false` refuses it. */
  setCoordinatorModel?: (ref: string) => boolean | Promise<boolean>;
  /** The live-worker cap the orchestrator gets; omitted keeps its default. */
  maxLiveWorkers?: number;
  /**
   * Record every durable roster commit, with the document it wrote and the board's lines as they
   * stand at that moment, so a test can count and inspect the writes one action costs.
   */
  recordCommits?: boolean;
  /** How long a worker may stay `waiting` before it is suspended; omitted never suspends. */
  idleTimeoutMs?: number;
}

/** One durable roster commit, as a test measures it. */
export interface RosterCommit {
  /** The parsed `roster.json` this commit wrote, unknown keys included. */
  roster: { title: string | null; members: Record<string, unknown>[] };
  /** The board's durable lines at the moment of the commit. */
  board: BoardPost[];
}

export interface SpawnHarness {
  base: string;
  repo: string;
  swarmDir: string;
  agentDir: string;
  sessionDir: string;
  roster: RosterStore;
  /** Every `roster.update` call the harness saw, by member name, so a test can count writes. */
  rosterUpdates: string[];
  board: BoardStore;
  workspace: WorkspaceManager;
  runtime: WorkerRuntime;
  orchestrator: SwarmOrchestrator;
  faux: ReturnType<typeof fauxProvider>;
  /** Every session the real SDK created, by worker name. */
  sessions: Map<string, AgentSession>;
  /** Every session creation the harness saw, in order, so a test can count revivals per member. */
  sessionCreations: string[];
  /** The session creations in flight right now: how far a batch has overlapped at this instant. */
  readonly sessionsInFlight: number;
  /** The most session creations the harness ever saw in flight at once. */
  readonly peakSessionsInFlight: number;
  /** The `customTools` each spawn passed to `createAgentSession`, by worker name. */
  tools: Map<string, ToolDefinition[]>;
  /** The options each spawn passed to `createAgentSession`, by worker name. */
  options: Map<string, CreateAgentSessionOptions>;
  /** The prompts the runtime dispatched, by worker name, with the options it passed. */
  prompts: Map<string, { text: string; options: unknown }[]>;
  /** The roster commits recorded so far, oldest first; empty unless `recordCommits` is set. */
  commits: RosterCommit[];
  /** Drop the commits recorded so far, so a later window is measured on its own. */
  clearCommits: () => void;
  /** The model refs the orchestrator validates spawns and switches against. */
  models: string[];
  /** Every ref the coordinator's own model was switched to, in order. */
  coordinatorSwitches: string[];
  respond: (steps: FauxResponseStep[]) => void;
  cleanup: () => Promise<void>;
}

const git = (cwd: string, args: readonly string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (error, _stdout, stderr) => {
      if (error === null) resolve();
      else reject(new Error(`git ${args.join(" ")}: ${stderr.trim() || error.message}`));
    });
  });

/**
 * One swarm on a real Git repository: the persisted roster, the board wired to the runtime's wake
 * handler, the workspace manager, a real `ModelRuntime` streaming the faux provider, and the real
 * `createAgentSession`, which the harness records so a test can await a worker's idle turn.
 */
export async function createSpawnHarness(options: SpawnHarnessOptions = {}): Promise<SpawnHarness> {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-spawn-"));
  const repo = path.join(base, "repo");
  const swarmDir = path.join(base, "swarm");
  const agentDir = path.join(base, "agent");
  const sessionDir = path.join(base, "sessions");
  await mkdir(repo, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(repo, "README.md"), "# fixture\n");
  await git(repo, ["init", "--initial-branch=main"]);
  await git(repo, ["config", "user.email", "fixture@example.com"]);
  await git(repo, ["config", "user.name", "Fixture"]);
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "fixture"]);

  // Two models, so a switch has somewhere to go; the first stays the default every spawn uses.
  const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
  const model = faux.getModel();
  const models = faux.models.map((entry) => `${entry.provider}/${entry.id}`);
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(faux.provider.id, "test");

  const commits: RosterCommit[] = [];
  // The recorder reads both files synchronously inside the roster's own commit: the document is
  // durable when the observer runs, and a read that finished after a later commit would report that
  // commit's document instead of this one's.
  const recordCommit = (): void => {
    const document = JSON.parse(
      readFileSync(path.join(swarmDir, "roster.json"), "utf8"),
    ) as RosterCommit["roster"];
    commits.push({ roster: document, board: readBoardFileSync(swarmDir) });
  };

  const roster = await RosterStore.open({
    swarmDir,
    coordinatorModel: `${model.provider}/${model.id}`,
    ...(options.recordCommits === true ? { onChange: recordCommit } : {}),
  });
  const rosterUpdates: string[] = [];
  // Wrap the store so a test can tell one roster write from two of the same row.
  const update = roster.update.bind(roster);
  roster.update = (name, patch) => {
    rosterUpdates.push(name);
    return update(name, patch);
  };

  const sessions = new Map<string, AgentSession>();
  const sessionCreations: string[] = [];
  let sessionsInFlight = 0;
  let peakSessionsInFlight = 0;
  const tools = new Map<string, ToolDefinition[]>();
  const sessionOptions = new Map<string, CreateAgentSessionOptions>();
  const prompts = new Map<string, { text: string; options: unknown }[]>();
  const coordinatorSwitches: string[] = [];
  let runtime: WorkerRuntime | undefined;
  let orchestrator: SwarmOrchestrator | undefined;

  const board = await BoardStore.open({
    swarmDir,
    // The board reports the roster state as it is, `spawning` included, so its table and
    // `swarm({ action: "status" })`'s cannot disagree about a member. The spawner and depth travel
    // with it, since the one projection reports the spawn tree from either table.
    members: () =>
      roster.members().map((member) => ({
        name: member.name,
        state: member.state,
        model: member.model,
        workspace: {
          mode: member.workspaceRecord?.mode ?? ("inherit" as const),
          path: member.workspaceRecord?.path ?? "",
        },
        spawner: member.spawner,
        depth: member.depth,
      })),
    onWake: (member, posts) => {
      void runtime?.wake(member, posts);
    },
  });
  const workspace = new WorkspaceManager({ swarmDir });

  const recordSession = async (request: SpawnSessionRequest): Promise<CreateAgentSessionResult> => {
    tools.set(request.name, request.options.customTools ?? []);
    sessionOptions.set(request.name, request.options);
    sessionsInFlight += 1;
    peakSessionsInFlight = Math.max(peakSessionsInFlight, sessionsInFlight);
    try {
      await options.beforeSession?.(request.name);
      const result = await createAgentSession(request.options);
      const session = result.session;
      sessions.set(request.name, session);
      sessionCreations.push(request.name);
      const dispatched: { text: string; options: unknown }[] = [];
      prompts.set(request.name, dispatched);
      // Wrap the real dispatch so a test can read exactly what the runtime asked the session to send.
      const original = session.prompt.bind(session);
      session.prompt = (text: string, promptOptions?: Parameters<AgentSession["prompt"]>[1]) => {
        dispatched.push({ text, options: promptOptions });
        return original(text, promptOptions);
      };
      return result;
    } finally {
      sessionsInFlight -= 1;
    }
  };

  runtime = await WorkerRuntime.open({
    swarmDir,
    coordinatorCwd: repo,
    roster,
    board,
    workspace,
    modelRuntime,
    agentDir,
    sessionDir,
    workerExtensions: options.workerExtensions ?? "none",
    ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    customTools: (name) => {
      if (orchestrator === undefined) throw new Error("the orchestrator is not ready");
      return createWorkerTools({ caller: name, orchestrator, runtime: runtime as WorkerRuntime });
    },
    createSession: options.createSession ?? recordSession,
  });

  orchestrator = await SwarmOrchestrator.open({
    swarmDir,
    roster,
    workerRuntime: runtime,
    availableModels: () => faux.models.map((entry) => ({ provider: entry.provider, id: entry.id })),
    coordinatorModel: `${model.provider}/${model.id}`,
    ...(options.coordinatorSessionFile === undefined
      ? {}
      : { coordinatorSessionFile: options.coordinatorSessionFile }),
    setCoordinatorModel: async (ref) => {
      coordinatorSwitches.push(ref);
      // The host's own switch is what decides credentials; here the fixture records the request.
      return options.setCoordinatorModel === undefined
        ? true
        : await options.setCoordinatorModel(ref);
    },
    // The same wiring the extension passes: `status()` reports the board's own table, so a runtime
    // case reads the row the two production tables report.
    memberTable: () => board.memberTable(),
    ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
  });

  return {
    base,
    repo,
    swarmDir,
    agentDir,
    sessionDir,
    roster,
    rosterUpdates,
    board,
    workspace,
    runtime,
    orchestrator,
    faux,
    sessions,
    sessionCreations,
    commits,
    clearCommits: () => {
      commits.length = 0;
    },
    get sessionsInFlight() {
      return sessionsInFlight;
    },
    get peakSessionsInFlight() {
      return peakSessionsInFlight;
    },
    tools,
    options: sessionOptions,
    prompts,
    models,
    coordinatorSwitches,
    respond: (steps) => faux.appendResponses(steps),
    cleanup: async () => {
      await runtime?.dispose();
      await board.close();
      await removeTree(base);
    },
  };
}

/**
 * Remove the harness's temp tree. A turn's settle writes its roster row after the session reports
 * itself idle, so a write can still land while the tree is removed and recreate a directory the
 * removal just emptied; the removal is retried until those writes stop instead of failing on one.
 */
const removeTree = async (base: string): Promise<void> => {
  const deadline = performance.now() + 1000;
  for (;;) {
    try {
      await rm(base, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" || performance.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
};

/**
 * Hold every recorded session creation at the fixture's `beforeSession` hook until `open()` runs, so
 * a test can observe a batch while it is still mid-spawn instead of racing it. `onHold` runs at each
 * hold, which is where a test samples the swarm as it stands at that moment.
 */
export function holdSessions(onHold?: (name: string) => void): {
  beforeSession: (name: string) => Promise<void>;
  open: () => void;
} {
  let open: () => void = () => undefined;
  const held = new Promise<void>((done) => {
    open = done;
  });
  return {
    beforeSession: async (name) => {
      onHold?.(name);
      await held;
    },
    open: () => open(),
  };
}

/** A faux response that records when the provider was first called and returns a plain text turn. */
export function firstRequest(text = "acknowledged"): {
  step: FauxResponseStep;
  requested: Promise<number>;
} {
  let resolve: (at: number) => void = () => undefined;
  const requested = new Promise<number>((done) => {
    resolve = done;
  });
  return {
    step: () => {
      resolve(performance.now());
      return fauxAssistantMessage(text);
    },
    requested,
  };
}

/**
 * Wait for an asynchronous effect to become observable. `agent_settled` handlers finish their
 * roster and board writes after the session reports itself idle, so a test that asserts on those
 * effects polls for them with a bounded deadline instead of racing the handler.
 */
export async function waitFor<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (performance.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The posts one `board.jsonl` text holds, in append order. */
const parseBoardLines = (contents: string): BoardPost[] =>
  contents
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as BoardPost);

/**
 * The committed board posts, read from `board.jsonl` so a test sees what is durable, not cached.
 * The synchronous form exists for the roster commit recorder, which runs inside a roster commit.
 */
export async function readBoardFile(swarmDir: string): Promise<BoardPost[]> {
  let contents: string;
  try {
    contents = await readFile(path.join(swarmDir, "board.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return parseBoardLines(contents);
}

const readBoardFileSync = (swarmDir: string): BoardPost[] => {
  let contents: string;
  try {
    contents = readFileSync(path.join(swarmDir, "board.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return parseBoardLines(contents);
};

/**
 * Park the next board append, so a test can interleave another operation with a spawn's window: a
 * spawn awaits `postMessage` for its brief, so `reached` resolves once that brief is at the door and
 * `release` lets the append through. Only the first append parks; every later one passes straight on.
 */
export function parkBriefPost(harness: SpawnHarness): {
  reached: Promise<void>;
  release: () => void;
} {
  const append: BoardStore["postMessage"] = harness.board.postMessage.bind(harness.board);
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markReached: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let parked = false;
  harness.board.postMessage = async (input: PostInput) => {
    if (!parked) {
      parked = true;
      markReached();
      await released;
    }
    return append(input);
  };
  return { reached, release };
}

/** The names `git worktree list` reports for the repository. */
export const worktrees = (repo: string): Promise<string[]> =>
  new Promise((resolve, reject) => {
    execFile("git", ["worktree", "list", "--porcelain"], { cwd: repo }, (error, stdout) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(
        stdout
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => line.slice("worktree ".length))
          .filter((target) => target !== repo),
      );
    });
  });

export type { FauxResponseStep };

/** The visible text of a session's messages for one role, in transcript order. */
export function transcriptText(session: AgentSession, role: string): string[] {
  const texts: string[] = [];
  for (const message of session.state.messages) {
    if (message.role !== role) continue;
    if (!("content" in message)) continue;
    const content = message.content;
    if (typeof content === "string") {
      texts.push(content);
      continue;
    }
    for (const block of content) {
      if (block.type === "text") texts.push(block.text);
    }
  }
  return texts;
}

/** Every `toolResult` message of a session, as the id it answers and its text. */
export function toolResults(session: AgentSession): { toolCallId: string; text: string }[] {
  const results: { toolCallId: string; text: string }[] = [];
  for (const message of session.state.messages) {
    if (message.role !== "toolResult") continue;
    results.push({
      toolCallId: message.toolCallId,
      text: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
    });
  }
  return results;
}

/** The roster row of one member, from the coordinator's own view of the swarm. */
export async function row(harness: SpawnHarness, name: string) {
  const rows = await harness.orchestrator.status("coordinator");
  const found = rows.members.find((member) => member.name === name);
  if (found === undefined) throw new Error(`no roster row for "${name}"`);
  return found;
}

/** Wait until one member's roster row satisfies `done`. */
export function awaitRow(
  harness: SpawnHarness,
  name: string,
  done: (member: Awaited<ReturnType<typeof row>>) => boolean,
) {
  return waitFor(() => row(harness, name), done, `roster row "${name}"`);
}

/** Spawn one worker through the orchestrator with the fixture's default model and workspace. */
export const addWorker = (
  harness: SpawnHarness,
  input: { name: string } & Record<string, unknown>,
) =>
  harness.orchestrator.add("coordinator", {
    model: `${harness.models[0]}`,
    workspace: "inherit",
    ...input,
  });

/** Wait for the fixture's recorded session of one worker to finish its turn. */
export const idle = async (harness: SpawnHarness, name: string): Promise<void> => {
  const session = harness.sessions.get(name);
  if (session === undefined) throw new Error(`no session recorded for "${name}"`);
  await session.waitForIdle();
};
