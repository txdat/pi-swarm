import { execFile } from "node:child_process";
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
import { type BoardPost, BoardStore } from "../../src/board/board-store.ts";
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
  workerExtensions?: "load" | "none";
}

export interface SpawnHarness {
  base: string;
  repo: string;
  swarmDir: string;
  agentDir: string;
  sessionDir: string;
  roster: RosterStore;
  board: BoardStore;
  workspace: WorkspaceManager;
  runtime: WorkerRuntime;
  orchestrator: SwarmOrchestrator;
  faux: ReturnType<typeof fauxProvider>;
  /** Every session the real SDK created, by worker name. */
  sessions: Map<string, AgentSession>;
  /** The `customTools` each spawn passed to `createAgentSession`, by worker name. */
  tools: Map<string, ToolDefinition[]>;
  /** The options each spawn passed to `createAgentSession`, by worker name. */
  options: Map<string, CreateAgentSessionOptions>;
  /** The prompts the runtime dispatched, by worker name, with the options it passed. */
  prompts: Map<string, { text: string; options: unknown }[]>;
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

  const faux = fauxProvider();
  const model = faux.getModel();
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(faux.provider.id, "test");

  const roster = await RosterStore.open({
    swarmDir,
    coordinatorModel: `${model.provider}/${model.id}`,
  });

  const sessions = new Map<string, AgentSession>();
  const tools = new Map<string, ToolDefinition[]>();
  const sessionOptions = new Map<string, CreateAgentSessionOptions>();
  const prompts = new Map<string, { text: string; options: unknown }[]>();
  let runtime: WorkerRuntime | undefined;
  let orchestrator: SwarmOrchestrator | undefined;

  const board = await BoardStore.open({
    swarmDir,
    // The board's member view predates the roster's `spawning` state; a tentative row reads as
    // `working` until its session exists, which is the truth the board needs for its warnings.
    members: () =>
      roster.members().map((member) => ({
        name: member.name,
        role: member.role,
        state: member.state === "spawning" ? "working" : member.state,
        model: member.model,
        channels: [...member.channels],
      })),
    onWake: (member, posts) => {
      void runtime?.wake(member, posts);
    },
  });
  const workspace = new WorkspaceManager({ swarmDir });

  const recordSession = async (request: SpawnSessionRequest): Promise<CreateAgentSessionResult> => {
    tools.set(request.name, request.options.customTools ?? []);
    sessionOptions.set(request.name, request.options);
    const result = await createAgentSession(request.options);
    const session = result.session;
    sessions.set(request.name, session);
    const dispatched: { text: string; options: unknown }[] = [];
    prompts.set(request.name, dispatched);
    // Wrap the real dispatch so a test can read exactly what the runtime asked the session to send.
    const original = session.prompt.bind(session);
    session.prompt = (text: string, promptOptions?: Parameters<AgentSession["prompt"]>[1]) => {
      dispatched.push({ text, options: promptOptions });
      return original(text, promptOptions);
    };
    return result;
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
    availableModels: () => [{ provider: model.provider, id: model.id }],
    coordinatorModel: `${model.provider}/${model.id}`,
  });

  return {
    base,
    repo,
    swarmDir,
    agentDir,
    sessionDir,
    roster,
    board,
    workspace,
    runtime,
    orchestrator,
    faux,
    sessions,
    tools,
    options: sessionOptions,
    prompts,
    respond: (steps) => faux.appendResponses(steps),
    cleanup: async () => {
      await runtime?.dispose();
      await board.close();
      await rm(base, { recursive: true, force: true });
    },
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

/** The committed board posts, read from `board.jsonl` so a test sees what is durable, not cached. */
export async function readBoardFile(swarmDir: string): Promise<BoardPost[]> {
  let contents: string;
  try {
    contents = await readFile(path.join(swarmDir, "board.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return contents
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as BoardPost);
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
