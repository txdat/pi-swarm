import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type FauxModelDefinition,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  createAgentSession,
  ModelRuntime,
  type ToolDefinition,
  type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { type BoardPost, BoardStore, type PostInput } from "../../src/board/board-store.ts";
import { createSwarmActions, type ModelRef } from "../../src/extension/session.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import { createWorkerTools, type SwarmActionHandler } from "../../src/runtime/tools.ts";
import { WorkerRuntime } from "../../src/runtime/worker-runtime.ts";
import type { WorkerExtensions } from "../../src/runtime/worker-session.ts";
import { WorkspaceManager } from "../../src/workspace/workspace-manager.ts";

export interface SpawnSessionRequest {
  name: string;
  options: CreateAgentSessionOptions;
}

export interface SpawnHarnessOptions {
  provider?: string;
  models?: FauxModelDefinition[];
  createSession?: (request: SpawnSessionRequest) => Promise<CreateAgentSessionResult>;
  beforeSession?: (name: string) => Promise<void> | void;
  workerExtensions?: WorkerExtensions;
  coordinatorSessionFile?: () => string | undefined;
  setCoordinatorModel?: (ref: string) => boolean | Promise<boolean>;
  maxLiveWorkers?: number;
  scopedModels?: () => readonly ModelRef[];
  allModels?: () => readonly ModelRef[];
  recordCommits?: boolean;
  workerThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  acpCommand?: readonly string[];
  recordUsage?: (record: UsageRecord) => void;
}

export interface RosterCommit {
  roster: { title: string | null; members: Record<string, unknown>[] };
  board: BoardPost[];
}

export interface SpawnHarness {
  base: string;
  repo: string;
  swarmDir: string;
  agentDir: string;
  sessionDir: string;
  roster: RosterStore;
  rosterUpdates: string[];
  board: BoardStore;
  workspace: WorkspaceManager;
  runtime: WorkerRuntime;
  actions: SwarmActionHandler;
  faux: ReturnType<typeof fauxProvider>;
  sessions: Map<string, AgentSession>;
  sessionCreations: string[];
  readonly sessionsInFlight: number;
  readonly peakSessionsInFlight: number;
  tools: Map<string, ToolDefinition[]>;
  options: Map<string, CreateAgentSessionOptions>;
  prompts: Map<string, { text: string; options: unknown }[]>;
  commits: RosterCommit[];
  clearCommits: () => void;
  models: string[];
  coordinatorSwitches: string[];
  usage: UsageRecord[];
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

export async function createSpawnHarness(options: SpawnHarnessOptions = {}): Promise<SpawnHarness> {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-spawn-"));
  const repo = path.join(base, "repo");
  const swarmDir = path.join(base, "swarm");
  const agentDir = path.join(base, "agent");
  const sessionDir = path.join(swarmDir, "sessions");
  await mkdir(repo, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(repo, "README.md"), "# fixture\n");
  await git(repo, ["init", "--initial-branch=main"]);
  await git(repo, ["config", "user.email", "fixture@example.com"]);
  await git(repo, ["config", "user.name", "Fixture"]);
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "fixture"]);

  const faux = fauxProvider({
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    models: options.models ?? [{ id: "faux-1" }, { id: "faux-2", reasoning: true }],
  });
  const model = faux.getModel();
  const models = faux.models.map((entry) => `${entry.provider}/${entry.id}`);
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(faux.provider.id, "test");

  const commits: RosterCommit[] = [];
  let recordEnabled = options.recordCommits === true;
  let lastRosterRaw = "";
  const recordCommit = (): void => {
    if (!recordEnabled) return;
    try {
      const rosterRaw = readFileSync(path.join(swarmDir, "roster.json"), "utf8");
      if (rosterRaw === lastRosterRaw) return;
      lastRosterRaw = rosterRaw;
      const document = JSON.parse(rosterRaw) as RosterCommit["roster"];
      commits.push({ roster: document, board: readBoardFileSync(swarmDir) });
    } catch {
      // Ignore live-state notifications before roster.json has been written.
    }
  };

  const roster = await RosterStore.open({
    swarmDir,
    coordinatorModel: `${model.provider}/${model.id}`,
    onChange: recordCommit,
  });
  const rosterUpdates: string[] = [];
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
  const usage: UsageRecord[] = [];
  let runtime: WorkerRuntime | undefined;
  let actions: SwarmActionHandler | undefined;

  const board = await BoardStore.open({
    swarmDir,
    members: () =>
      roster.members().map((member) => ({
        name: member.name,
        state: member.state,
        model: member.model,
        workspace: {
          mode: member.workspaceRecord?.mode ?? ("inherit" as const),
          path: member.workspaceRecord?.path ?? repo,
        },
        spawner: member.spawner,
        depth: member.depth,
        ...(member.spawnSeq === undefined ? {} : { spawnSeq: member.spawnSeq }),
      })),
    onWake: (member, posts, mentionsOnly, omitted) => {
      void runtime?.wake(member, posts, omitted, mentionsOnly);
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
    workerExtensions: options.workerExtensions ?? "none",
    ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
    ...(options.workerThinkingLevel === undefined
      ? {}
      : { workerThinkingLevel: options.workerThinkingLevel }),
    customTools: (name) => {
      if (actions === undefined) throw new Error("actions not ready");
      return createWorkerTools({ caller: name, actions });
    },
    createSession: options.createSession ?? recordSession,
    ...(options.acpCommand === undefined ? {} : { acpCommand: options.acpCommand }),
    recordUsage: (record) => {
      usage.push(record);
      options.recordUsage?.(record);
    },
  });

  const available = () => faux.models.map((entry) => ({ provider: entry.provider, id: entry.id }));
  actions = createSwarmActions({
    roster,
    board,
    runtime,
    availableModels: available,
    allModels: options.allModels ?? available,
    scopedModels: options.scopedModels ?? (() => []),
    ...(options.coordinatorSessionFile === undefined
      ? {}
      : { coordinatorSessionFile: options.coordinatorSessionFile }),
    setCoordinatorModel: async (ref) => {
      coordinatorSwitches.push(ref);
      return options.setCoordinatorModel === undefined
        ? true
        : await options.setCoordinatorModel(ref);
    },
    ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
  });
  tools.set("coordinator", createWorkerTools({ caller: "coordinator", actions }));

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
    actions,
    faux,
    sessions,
    sessionCreations,
    commits,
    clearCommits: () => {
      recordEnabled = true;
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
    usage,
    respond: (steps) => faux.appendResponses(steps),
    cleanup: async () => {
      await runtime?.dispose();
      await board.close();
      await removeTree(base);
    },
  };
}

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

/** Waits for the notice a worker's runtime posts when it settles idle without ever having posted. */
export const awaitSilentNotice = (swarmDir: string, name: string): Promise<BoardPost> =>
  waitFor(
    async () =>
      (await readBoardFile(swarmDir)).find(
        (post) =>
          post.member === name && post.text.includes(`worker "${name}" ended its turn without`),
      ),
    (post) => post !== undefined,
    `the silent-worker notice of "${name}"`,
  ) as Promise<BoardPost>;

const parseBoardLines = (contents: string): BoardPost[] =>
  contents
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as BoardPost);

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

export async function row(harness: SpawnHarness, name: string) {
  const rows = await harness.actions.status("coordinator");
  const found = rows.members.find((member) => member.name === name);
  if (found === undefined) throw new Error(`no roster row for "${name}"`);
  return found;
}

export function awaitRow(
  harness: SpawnHarness,
  name: string,
  done: (member: Awaited<ReturnType<typeof row>>) => boolean,
) {
  return waitFor(() => row(harness, name), done, `roster row "${name}"`);
}

export const addWorker = (
  harness: SpawnHarness,
  input: { name: string; brief: string } & Record<string, unknown>,
) =>
  harness.actions.add("coordinator", {
    model: `${harness.models[0]}`,
    workspace: "inherit",
    ...input,
  });

export const idle = async (harness: SpawnHarness, name: string): Promise<void> => {
  const session = harness.sessions.get(name);
  if (session === undefined) throw new Error(`no session recorded for "${name}"`);
  await session.waitForIdle();
};
