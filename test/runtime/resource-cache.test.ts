import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { BoardStore } from "../../src/board/board-store.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import { WorkerRuntime } from "../../src/runtime/worker-runtime.ts";
import {
  type BaseResourceLoaderFactory,
  type SessionRequest,
  type WorkerContextFiles,
  type WorkerExtensions,
  type WorkerSkills,
  type WorkerThinkingLevel,
  workerSystemPrompt,
} from "../../src/runtime/worker-session.ts";
import { WorkspaceManager } from "../../src/workspace/workspace-manager.ts";
import { createSpawnHarness } from "./spawn-fixture.ts";

const MODEL = "faux/faux-1";

const git = (cwd: string, args: readonly string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (error, _stdout, stderr) => {
      if (error === null) resolve();
      else reject(new Error(`git ${args.join(" ")}: ${stderr.trim() || error.message}`));
    });
  });

interface CacheHarness {
  repo: string;
  agentDir: string;
  swarmDir: string;
  sessionDir: string;
  roster: RosterStore;
  board: BoardStore;
  runtime: WorkerRuntime;
  sessionOptions: Map<string, CreateAgentSessionOptions>;
  sessions: Map<string, AgentSession>;
  creations: string[];
  loads: string[];
  reloads: string[];
  respond: (text?: string) => void;
  cleanup: () => Promise<void>;
}

async function createCacheHarness(
  options: {
    workerExtensions?: WorkerExtensions;
    workerSkills?: WorkerSkills;
    workerContextFiles?: WorkerContextFiles;
    workerThinkingLevel?: WorkerThinkingLevel;
    appendPrompts?: { static: string[]; extensions: string[] };
    staticOrder?: "descending";
  } = {},
): Promise<CacheHarness> {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-cache-"));
  const repo = path.join(base, "repo");
  const swarmDir = path.join(base, "swarm");
  const agentDir = path.join(base, "agent");
  const sessionDir = path.join(swarmDir, "sessions");
  await mkdir(repo, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(repo, "AGENTS.md"), "# fixture\n\nResource cache fixture guidance.\n");
  await git(repo, ["init", "--initial-branch=main"]);
  await git(repo, ["config", "user.email", "fixture@example.com"]);
  await git(repo, ["config", "user.name", "Fixture"]);
  await git(repo, ["add", "AGENTS.md"]);
  await git(repo, ["commit", "-m", "fixture"]);

  const faux = fauxProvider({ models: [{ id: "faux-1" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey(faux.provider.id, "test");

  const loads: string[] = [];
  const reloads: string[] = [];
  const createBaseLoader: BaseResourceLoaderFactory = (input) => {
    const staticBase = input.extensionOptions.noExtensions;
    const key = `${input.cwd}|${input.agentDir}${staticBase ? "" : "|extensions"}`;
    loads.push(key);
    const loader = new DefaultResourceLoader({
      cwd: input.cwd,
      agentDir: input.agentDir,
      settingsManager: input.settingsManager,
      ...input.staticOptions,
      ...input.extensionOptions,
      ...(options.appendPrompts === undefined
        ? {}
        : { appendSystemPrompt: options.appendPrompts[staticBase ? "static" : "extensions"] }),
    });
    const reload = loader.reload.bind(loader);
    loader.reload = async (reloadOptions) => {
      reloads.push(key);
      await reload(reloadOptions);
    };
    if (staticBase && options.staticOrder === "descending") {
      const skills = loader.getSkills.bind(loader);
      loader.getSkills = () => {
        const result = skills();
        return { skills: descendingByName(result.skills), diagnostics: result.diagnostics };
      };
      const prompts = loader.getPrompts.bind(loader);
      loader.getPrompts = () => {
        const result = prompts();
        return { prompts: descendingByName(result.prompts), diagnostics: result.diagnostics };
      };
      const agentsFiles = loader.getAgentsFiles.bind(loader);
      loader.getAgentsFiles = () => ({
        agentsFiles: descendingByPath(agentsFiles().agentsFiles),
      });
    }
    return loader;
  };

  const roster = await RosterStore.open({ swarmDir, coordinatorModel: MODEL });
  const sessionOptions = new Map<string, CreateAgentSessionOptions>();
  const sessions = new Map<string, AgentSession>();
  const creations: string[] = [];
  let runtime: WorkerRuntime | undefined;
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
      })),
    onWake: (member, posts) => {
      void runtime?.wake(member, posts);
    },
  });
  const workspace = new WorkspaceManager({ swarmDir });
  const recordSession = async (request: SessionRequest): Promise<CreateAgentSessionResult> => {
    sessionOptions.set(request.name, request.options);
    const result = await createAgentSession(request.options);
    creations.push(request.name);
    sessions.set(request.name, result.session);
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
    workerExtensions: options.workerExtensions ?? "none",
    workerSkills: options.workerSkills ?? "inherit",
    workerContextFiles: options.workerContextFiles ?? "inherit",
    ...(options.workerThinkingLevel === undefined
      ? {}
      : { workerThinkingLevel: options.workerThinkingLevel }),
    createBaseLoader,
    createSession: recordSession,
  });

  return {
    repo,
    agentDir,
    swarmDir,
    sessionDir,
    roster,
    board,
    runtime,
    sessionOptions,
    sessions,
    creations,
    loads,
    reloads,
    respond: (text = "acknowledged") => faux.appendResponses([fauxAssistantMessage(text)]),
    cleanup: async () => {
      await runtime?.dispose();
      await board.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

const spawnWorker = (
  harness: CacheHarness,
  name: string,
  workspace: "inherit" | "share" = "inherit",
) => {
  harness.respond();
  return harness.runtime.spawn({
    caller: "coordinator",
    name,
    brief: `do ${name}'s work`,
    model: MODEL,
    workspace,
  });
};

const loaderOf = (harness: CacheHarness, name: string): ResourceLoader => {
  const loader = harness.sessionOptions.get(name)?.resourceLoader;
  assert.ok(loader !== undefined, `no resource loader recorded for "${name}"`);
  return loader;
};

const roleBlock = (): string => workerSystemPrompt();

const descendingByName = <T extends { name: string }>(entries: T[]): T[] =>
  [...entries].sort((left, right) =>
    left.name < right.name ? 1 : left.name > right.name ? -1 : 0,
  );

const descendingByPath = <T extends { path: string }>(entries: T[]): T[] =>
  [...entries].sort((left, right) =>
    left.path < right.path ? 1 : left.path > right.path ? -1 : 0,
  );

const seedSkill = async (agentDir: string, name: string): Promise<void> => {
  const dir = path.join(agentDir, "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: the ${name} skill\n---\nthe ${name} body\n`,
  );
};

test("inherit workers on one cwd share one static discovery result", async (t) => {
  const harness = await createCacheHarness();
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");

  const key = `${harness.repo}|${harness.agentDir}`;
  assert.deepEqual(harness.loads, [key]);
  assert.deepEqual(harness.reloads, [key]);

  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  assert.notEqual(first, second);

  assert.deepEqual(first.getSkills().skills, second.getSkills().skills);
  assert.deepEqual(first.getPrompts().prompts, second.getPrompts().prompts);
  assert.deepEqual(first.getThemes().themes, second.getThemes().themes);
  assert.equal(first.getAgentsFiles().agentsFiles, second.getAgentsFiles().agentsFiles);
  assert.equal(first.getSystemPrompt(), second.getSystemPrompt());
  assert.deepEqual(first.getExtensions().extensions, second.getExtensions().extensions);
  assert.deepEqual(first.getExtensions().errors, second.getExtensions().errors);

  const agentsFiles = first.getAgentsFiles().agentsFiles;
  assert.equal(agentsFiles.length, 1);
  assert.equal(agentsFiles[0].path, path.join(harness.repo, "AGENTS.md"));
  assert.match(agentsFiles[0].content, /Resource cache fixture guidance/);
});

test("two workers share a byte-identical static appendSystemPrompt with no dynamic identity", async (t) => {
  const harness = await createCacheHarness();
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");

  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  assert.deepEqual(first.getAppendSystemPrompt(), [roleBlock()]);
  assert.deepEqual(second.getAppendSystemPrompt(), [roleBlock()]);
  assert.deepEqual(first.getAppendSystemPrompt(), second.getAppendSystemPrompt());
  const block = first.getAppendSystemPrompt().at(-1) ?? "";
  assert.doesNotMatch(block, /"w1"|"w2"|inherit/);
  assert.equal(block.includes(harness.repo), false);
});

test("a shared static base sorts resources deterministically and filters coordinator-only skills", async (t) => {
  const harness = await createCacheHarness({ staticOrder: "descending" });
  t.after(harness.cleanup);
  const previousHome = process.env.HOME;
  process.env.HOME = path.join(path.dirname(harness.agentDir), "home");
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  await seedSkill(harness.agentDir, "zeta");
  await seedSkill(harness.agentDir, "alpha");
  await seedSkill(harness.agentDir, "mike");
  await seedSkill(harness.agentDir, "swarm");
  await seedSkill(harness.agentDir, "swarm-pane");
  await seedSkill(harness.agentDir, "swarm-monitor");

  const promptsDir = path.join(harness.agentDir, "prompts");
  await mkdir(promptsDir, { recursive: true });
  await writeFile(path.join(promptsDir, "zeta.md"), "the zeta prompt\n");
  await writeFile(path.join(promptsDir, "alpha.md"), "the alpha prompt\n");
  await writeFile(path.join(promptsDir, "mike.md"), "the mike prompt\n");
  await writeFile(path.join(harness.agentDir, "AGENTS.md"), "the agent dir guidance\n");

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");
  await spawnWorker(harness, "monitor");

  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  const mon = loaderOf(harness, "monitor");
  const skillNames = (loader: ResourceLoader): string[] =>
    loader.getSkills().skills.map((skill) => skill.name);
  const promptNames = (loader: ResourceLoader): string[] =>
    loader.getPrompts().prompts.map((prompt) => prompt.name);
  const contextPaths = (loader: ResourceLoader): string[] =>
    loader.getAgentsFiles().agentsFiles.map((file) => file.path);
  const expectedContextPaths = [
    path.join(harness.agentDir, "AGENTS.md"),
    path.join(harness.repo, "AGENTS.md"),
  ];

  // Regular workers exclude swarm, swarm-pane, and swarm-monitor; third-party skills stay sorted.
  assert.deepEqual(skillNames(first), ["alpha", "mike", "zeta"]);
  assert.deepEqual(skillNames(second), ["alpha", "mike", "zeta"]);
  // Monitor excludes swarm and swarm-pane, but keeps swarm-monitor.
  assert.deepEqual(skillNames(mon), ["alpha", "mike", "swarm-monitor", "zeta"]);
  // Headless workers never expand a prompt template or render a theme, so neither is loaded.
  assert.deepEqual(promptNames(first), []);
  assert.deepEqual(first.getThemes().themes, []);
  assert.deepEqual(contextPaths(first), expectedContextPaths);
  assert.deepEqual(contextPaths(second), expectedContextPaths);
  assert.deepEqual(first.getSkills().skills, second.getSkills().skills);
  assert.equal(first.getAgentsFiles().agentsFiles, second.getAgentsFiles().agentsFiles);
});

test("a worker's extension-contributed skill stays out of its neighbour's resources", async (t) => {
  const harness = await createCacheHarness({ workerExtensions: "load" });
  t.after(harness.cleanup);
  await seedSkill(harness.agentDir, "static-skill");
  const extraDir = path.join(path.dirname(harness.agentDir), "extra", "extra-skill");
  await mkdir(extraDir, { recursive: true });
  await writeFile(
    path.join(extraDir, "SKILL.md"),
    "---\nname: extra-skill\ndescription: the extra skill\n---\nthe extra body\n",
  );

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");
  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  const skillNames = (loader: ResourceLoader): string[] =>
    loader.getSkills().skills.map((skill) => skill.name);
  assert.deepEqual(skillNames(first), ["static-skill"]);
  const sharedSkills = first.getSkills().skills;

  first.extendResources({
    skillPaths: [
      { path: extraDir, metadata: { source: "test", scope: "temporary", origin: "top-level" } },
    ],
  });

  assert.deepEqual(skillNames(first), ["static-skill", "extra-skill"]);
  assert.deepEqual(skillNames(second), ["static-skill"]);
  assert.deepEqual(second.getSkills().skills, sharedSkills);
});

test("a worker on a different cwd loads its own base", async (t) => {
  const harness = await createCacheHarness();
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  const shared = await spawnWorker(harness, "w2", "share");

  const worktree = harness.sessionOptions.get("w2")?.cwd;
  assert.ok(typeof worktree === "string" && worktree !== harness.repo);
  assert.equal(shared.workspaceRecord.path, worktree);
  assert.deepEqual(harness.loads, [
    `${harness.repo}|${harness.agentDir}`,
    `${worktree}|${harness.agentDir}`,
  ]);
  assert.equal(harness.reloads.length, 2);
  assert.notEqual(
    loaderOf(harness, "w1").getAgentsFiles().agentsFiles,
    loaderOf(harness, "w2").getAgentsFiles().agentsFiles,
  );
});

test("workers that load the host's extensions share one static discovery result", async (t) => {
  const harness = await createCacheHarness({ workerExtensions: "load" });
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");

  const key = `${harness.repo}|${harness.agentDir}`;
  assert.deepEqual(harness.loads, [key, `${key}|extensions`, `${key}|extensions`]);
  assert.deepEqual(harness.reloads, [key, `${key}|extensions`, `${key}|extensions`]);

  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  assert.notEqual(first, second);
  assert.deepEqual(first.getSkills().skills, second.getSkills().skills);
  assert.deepEqual(first.getPrompts().prompts, second.getPrompts().prompts);
  assert.deepEqual(first.getThemes().themes, second.getThemes().themes);
  assert.equal(first.getAgentsFiles().agentsFiles, second.getAgentsFiles().agentsFiles);
  assert.equal(first.getSystemPrompt(), second.getSystemPrompt());
  assert.notEqual(first.getExtensions(), second.getExtensions());
  assert.deepEqual(second.getAppendSystemPrompt(), [roleBlock()]);
});

test("a worker's append prompt is static entries, then extension entries, then its role block", async (t) => {
  const harness = await createCacheHarness({
    workerExtensions: "load",
    appendPrompts: {
      static: ["shared static instructions"],
      extensions: ["extension instructions"],
    },
  });
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");

  assert.deepEqual(loaderOf(harness, "w1").getAppendSystemPrompt(), [
    "shared static instructions",
    "extension instructions",
    roleBlock(),
  ]);
});

test("an append file the shared base discovers is stated once", async (t) => {
  const harness = await createCacheHarness({ workerExtensions: "load" });
  t.after(harness.cleanup);
  await writeFile(path.join(harness.agentDir, "APPEND_SYSTEM.md"), "global append guidance\n");

  await spawnWorker(harness, "w1");

  assert.deepEqual(loaderOf(harness, "w1").getAppendSystemPrompt(), [
    "global append guidance\n",
    roleBlock(),
  ]);
});

test("the worker system prompt is static and contains shared swarm rules without dynamic identity", () => {
  const block = workerSystemPrompt();
  assert.ok(block.includes("automatically parked (mentions_only: true)"), block);
  assert.ok(block.includes('"[done]"'), block);
  assert.ok(block.includes("initial brief message"), block);
  assert.doesNotMatch(block, /"w1"|Your spawner is|Your workspace is/);
});

test("a reopened member reuses the base its swarm already loaded", async (t) => {
  const harness = await createCacheHarness();
  t.after(harness.cleanup);

  const seed = SessionManager.create(harness.repo, harness.sessionDir);
  seed.appendMessage({ role: "user", content: "prior", timestamp: Date.now() });
  const seedFile = seed.getSessionFile();
  assert.ok(typeof seedFile === "string");
  await harness.roster.add({ name: "w1", spawner: "coordinator", model: MODEL });
  await harness.roster.update("w1", {
    status: "stopped",
    sessionFile: seedFile,
    workspaceRecord: {
      mode: "inherit",
      path: harness.repo,
      managed: false,
      cleanupPending: false,
      repoRoot: null,
    },
  });
  harness.board.park("w1", 0, true);

  await spawnWorker(harness, "w2");
  const w2Loader = loaderOf(harness, "w2");

  harness.respond("back to work");
  await harness.runtime.post("coordinator", "@w1 back to work");
  await waitFor(() => harness.sessions.get("w1") !== undefined, Boolean, "the reopened session");

  const key = `${harness.repo}|${harness.agentDir}`;
  assert.deepEqual(harness.loads, [key]);
  assert.deepEqual(harness.reloads, [key]);
  assert.deepEqual(harness.creations, ["w2", "w1"]);
  const reopened = loaderOf(harness, "w1");
  assert.notEqual(reopened, w2Loader);
  assert.equal(reopened.getAgentsFiles().agentsFiles, w2Loader.getAgentsFiles().agentsFiles);
});

test("disposing the runtime clears the cache a later spawn loads again", async (t) => {
  const harness = await createCacheHarness();
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  const key = `${harness.repo}|${harness.agentDir}`;
  assert.deepEqual(harness.loads, [key]);

  await harness.runtime.dispose();
  await spawnWorker(harness, "w2");

  assert.deepEqual(harness.loads, [key, key]);
  assert.deepEqual(harness.reloads, [key, key]);
  assert.notEqual(
    loaderOf(harness, "w1").getAgentsFiles().agentsFiles,
    loaderOf(harness, "w2").getAgentsFiles().agentsFiles,
  );
});

test("the cache loads a key once, drops it on clear, and retries a failed load", async (t) => {
  const { ResourceLoaderCache } = await import("../../src/runtime/worker-session.ts");
  const root = await mkdtemp(path.join(tmpdir(), "pi-swarm-cache-unit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const other = path.join(root, "other");
  const cache = new ResourceLoaderCache();
  const built: string[] = [];
  const build = (cwd: string): ResourceLoader => {
    built.push(cwd);
    return new DefaultResourceLoader({ cwd, agentDir: root });
  };
  const loader = async (cwd: string) => build(cwd);

  const [first, second] = await Promise.all([
    cache.acquire(root, root, loader.bind(null, root)),
    cache.acquire(root, root, loader.bind(null, root)),
  ]);
  assert.equal(first, second);
  assert.deepEqual(built, [root]);
  assert.equal(await cache.acquire(root, root, loader.bind(null, root)), first);
  assert.deepEqual(built, [root]);

  await cache.acquire(other, root, loader.bind(null, other));
  assert.deepEqual(built, [root, other]);

  cache.clear();
  const afterClear = await cache.acquire(root, root, loader.bind(null, root));
  assert.notEqual(afterClear, first);
  assert.deepEqual(built, [root, other, root]);

  await assert.rejects(
    cache.acquire(other, root, async () => {
      throw new Error("the disk went away");
    }),
    /the disk went away/,
  );
  await cache.acquire(other, root, loader.bind(null, other));
  assert.deepEqual(built, [root, other, root, other]);
});

test("workerSkills and workerContextFiles default to none, keep swarm-monitor for monitors, and share worktree scans", async (t) => {
  const harness = await createCacheHarness({
    workerSkills: "none",
    workerContextFiles: "none",
  });
  t.after(harness.cleanup);

  await seedSkill(harness.agentDir, "custom-skill");
  await writeFile(path.join(harness.agentDir, "AGENTS.md"), "global guidance\n");

  await spawnWorker(harness, "w1", "inherit");
  await spawnWorker(harness, "w2", "share");
  await spawnWorker(harness, "monitor", "inherit");

  const w1 = loaderOf(harness, "w1");
  const w2 = loaderOf(harness, "w2");
  const mon = loaderOf(harness, "monitor");

  assert.deepEqual(w1.getSkills().skills, []);
  assert.deepEqual(w1.getAgentsFiles().agentsFiles, []);
  assert.deepEqual(w2.getSkills().skills, []);
  assert.deepEqual(w2.getAgentsFiles().agentsFiles, []);
  assert.deepEqual(
    mon.getSkills().skills.map((s) => s.name),
    ["swarm-monitor"],
  );
  assert.deepEqual(mon.getAgentsFiles().agentsFiles, []);
  assert.equal(harness.loads.length, 1);
  assert.deepEqual(harness.loads, [`${harness.repo}|${harness.agentDir}`]);
});

async function waitFor<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  label: string,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("spawns that load no extensions scan the disk once across share worktrees (F41)", async (t) => {
  const reload = DefaultResourceLoader.prototype.reload;
  let reloads = 0;
  DefaultResourceLoader.prototype.reload = async function (this: DefaultResourceLoader, options) {
    reloads += 1;
    return reload.call(this, options);
  };
  t.after(() => {
    DefaultResourceLoader.prototype.reload = reload;
  });
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));

  for (const name of ["w1", "w2", "w3", "w4"]) {
    await harness.actions.add("coordinator", {
      name,
      brief: "b",
      model: harness.models[0],
      workspace: name === "w1" ? "inherit" : "share",
    });
  }

  assert.equal(reloads, 1);
  const loader = harness.options.get("w2")?.resourceLoader;
  assert.ok(loader !== undefined);
  assert.deepEqual(loader.getExtensions().extensions, []);
  assert.equal(loader.getAppendSystemPrompt().at(-1), workerSystemPrompt());
});

test("an inherit helper of a share worker reuses the worker's resource discovery cache (F76)", async (t) => {
  const reload = DefaultResourceLoader.prototype.reload;
  let reloads = 0;
  DefaultResourceLoader.prototype.reload = async function (this: DefaultResourceLoader, options) {
    reloads += 1;
    return reload.call(this, options);
  };
  t.after(() => {
    DefaultResourceLoader.prototype.reload = reload;
  });
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("lead"), fauxAssistantMessage("helper")]);
  await harness.actions.add("coordinator", {
    name: "w1",
    brief: "lead",
    model: MODEL,
    workspace: "share",
  });
  await harness.sessions.get("w1")?.waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await harness.actions.add("w1", {
    name: "h1",
    brief: "help",
    model: MODEL,
    workspace: "inherit",
  });
  await harness.sessions.get("h1")?.waitForIdle();
  assert.equal(reloads, 1);
});
