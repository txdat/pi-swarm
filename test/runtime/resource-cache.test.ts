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
} from "@earendil-works/pi-coding-agent";
import { BoardStore } from "../../src/board/board-store.ts";
import { RosterStore } from "../../src/runtime/roster.ts";
import { WorkerRuntime } from "../../src/runtime/worker-runtime.ts";
import {
  type BaseResourceLoaderFactory,
  type SessionRequest,
  workerSystemPrompt,
} from "../../src/runtime/worker-session.ts";
import { WorkspaceManager } from "../../src/workspace/workspace-manager.ts";

const MODEL = "faux/faux-1";

const git = (cwd: string, args: readonly string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (error, _stdout, stderr) => {
      if (error === null) resolve();
      else reject(new Error(`git ${args.join(" ")}: ${stderr.trim() || error.message}`));
    });
  });

/**
 * One swarm over a temp repository, with a base-loader seam that records every loader the runtime
 * builds and every reload it runs, so a test can count what a spawn or a reopen costs the disk.
 */
interface CacheHarness {
  repo: string;
  agentDir: string;
  swarmDir: string;
  roster: RosterStore;
  runtime: WorkerRuntime;
  /** The options each spawn passed to `createAgentSession`, by worker name. */
  sessionOptions: Map<string, CreateAgentSessionOptions>;
  /** The sessions the real SDK created, by worker name. */
  sessions: Map<string, AgentSession>;
  /** Every session creation the runtime asked for, in order, so a reopen is told from a spawn. */
  creations: string[];
  /**
   * One `cwd|agentDir` key per loader the seam built, in creation order: the key alone for the
   * shared static base, and `key|extensions` for a per-worker extension-only loader.
   */
  loads: string[];
  /** One key per reload the runtime ran, tagged as `loads` tags it. */
  reloads: string[];
  /** Queue one assistant turn, so the next spawned or woken worker has a response to run. */
  respond: (text?: string) => void;
  cleanup: () => Promise<void>;
}

async function createCacheHarness(
  options: {
    workerExtensions?: "load" | "none" | string[];
    idleTimeoutMs?: number;
    /** An append prompt per layer, so a test can tell the layers apart in the composed prompt. */
    appendPrompts?: { static: string[]; extensions: string[] };
    /**
     * Report the static scan in descending name order, the way an arbitrary filesystem enumeration
     * can, so a test can prove the fixed order comes from this package and not from the disk.
     */
    staticOrder?: "descending";
  } = {},
): Promise<CacheHarness> {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-cache-"));
  const repo = path.join(base, "repo");
  const swarmDir = path.join(base, "swarm");
  const agentDir = path.join(base, "agent");
  const sessionDir = path.join(base, "sessions");
  await mkdir(repo, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  // A context file an `inherit` worker and a `share` worktree both discover, so a shared result is
  // told apart from an empty one.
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
    // The static base skips extension discovery; every other loader is the per-worker extension layer.
    const staticBase =
      input.extensionOptions.noExtensions &&
      input.extensionOptions.additionalExtensionPaths === undefined;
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
      // The fixed order under test has to come from the package, not from readdir: report the scan
      // in the order a filesystem may enumerate it instead.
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
    sessionDir,
    workerExtensions: options.workerExtensions ?? "none",
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    createBaseLoader,
    createSession: recordSession,
  });

  return {
    repo,
    agentDir,
    swarmDir,
    roster,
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

/** Spawn one worker on the harness's repository, briefing it with one queued faux turn. */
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
    channels: [],
    role: "worker",
  });
};

/** The resource loader one spawn handed the SDK. */
const loaderOf = (harness: CacheHarness, name: string): ResourceLoader => {
  const loader = harness.sessionOptions.get(name)?.resourceLoader;
  assert.ok(loader !== undefined, `no resource loader recorded for "${name}"`);
  return loader;
};

/** The role block a worker states about itself, as the runtime appends it. */
const roleBlock = (name: string, mode: "inherit" | "share", cwd: string): string =>
  workerSystemPrompt({
    name,
    role: "worker",
    channels: [],
    spawner: "coordinator",
    workspace: { mode, path: cwd },
  });

/** A discovery result in the order a filesystem may enumerate it: a name descending. */
const descendingByName = <T extends { name: string }>(entries: T[]): T[] =>
  [...entries].sort((left, right) =>
    left.name < right.name ? 1 : left.name > right.name ? -1 : 0,
  );

/** A path-keyed discovery result in the order a filesystem may enumerate it: a path descending. */
const descendingByPath = <T extends { path: string }>(entries: T[]): T[] =>
  [...entries].sort((left, right) =>
    left.path < right.path ? 1 : left.path > right.path ? -1 : 0,
  );

/** A skill a discovery scan finds under its default `skills/` directory. */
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
  // Each worker still holds its own loader; only the scan behind it is shared.
  assert.notEqual(first, second);

  // Every static accessor reports the one discovery result both sessions read.
  assert.equal(first.getSkills().skills, second.getSkills().skills);
  assert.equal(first.getPrompts().prompts, second.getPrompts().prompts);
  assert.equal(first.getThemes().themes, second.getThemes().themes);
  assert.equal(first.getAgentsFiles().agentsFiles, second.getAgentsFiles().agentsFiles);
  assert.equal(first.getSystemPrompt(), second.getSystemPrompt());
  assert.equal(first.getExtensions(), second.getExtensions());

  // The shared result is the discovery of the cwd the workers share, not an empty one.
  const agentsFiles = first.getAgentsFiles().agentsFiles;
  assert.equal(agentsFiles.length, 1);
  assert.equal(agentsFiles[0].path, path.join(harness.repo, "AGENTS.md"));
  assert.match(agentsFiles[0].content, /Resource cache fixture guidance/);
});

test("a shared discovery result never carries another worker's role block", async (t) => {
  const harness = await createCacheHarness();
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");

  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  assert.deepEqual(first.getAppendSystemPrompt(), [roleBlock("w1", "inherit", harness.repo)]);
  assert.deepEqual(second.getAppendSystemPrompt(), [roleBlock("w2", "inherit", harness.repo)]);
  // Each prompt names its own worker and no other, so nothing of w1's reached w2.
  const firstBlock = first.getAppendSystemPrompt().at(-1) ?? "";
  const secondBlock = second.getAppendSystemPrompt().at(-1) ?? "";
  assert.match(firstBlock, /"w1"/);
  assert.doesNotMatch(firstBlock, /"w2"/);
  assert.match(secondBlock, /"w2"/);
  assert.doesNotMatch(secondBlock, /"w1"/);
  // The base entries the shared loader contributes are identical for both workers.
  assert.deepEqual(
    first.getAppendSystemPrompt().slice(0, -1),
    second.getAppendSystemPrompt().slice(0, -1),
  );
});

test("a shared static base reports its skills, prompts, and context files in one fixed order", async (t) => {
  const harness = await createCacheHarness({ staticOrder: "descending" });
  t.after(harness.cleanup);
  // Keep the user's own discovered skills out of the fixture: the scan reads $HOME/.agents/skills.
  const previousHome = process.env.HOME;
  process.env.HOME = path.join(path.dirname(harness.agentDir), "home");
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  // Seeded in an order that is neither the sorted one nor the scan's: only the fixed order may win.
  await seedSkill(harness.agentDir, "zeta");
  await seedSkill(harness.agentDir, "alpha");
  await seedSkill(harness.agentDir, "mike");
  const promptsDir = path.join(harness.agentDir, "prompts");
  await mkdir(promptsDir, { recursive: true });
  await writeFile(path.join(promptsDir, "zeta.md"), "the zeta prompt\n");
  await writeFile(path.join(promptsDir, "alpha.md"), "the alpha prompt\n");
  await writeFile(path.join(promptsDir, "mike.md"), "the mike prompt\n");
  // A second context file beside the repo's own, so the scan has two paths to order.
  await writeFile(path.join(harness.agentDir, "AGENTS.md"), "the agent dir guidance\n");

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");

  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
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
  // The scan reported these descending; a creation-order or readdir-order report would fail here.
  assert.deepEqual(skillNames(first), ["alpha", "mike", "zeta"]);
  assert.deepEqual(skillNames(second), ["alpha", "mike", "zeta"]);
  assert.deepEqual(promptNames(first), ["alpha", "mike", "zeta"]);
  assert.deepEqual(promptNames(second), ["alpha", "mike", "zeta"]);
  assert.deepEqual(contextPaths(first), expectedContextPaths);
  assert.deepEqual(contextPaths(second), expectedContextPaths);
  // Both workers read the one sorted result, not a per-worker copy of it.
  assert.equal(first.getSkills().skills, second.getSkills().skills);
  assert.equal(first.getPrompts().prompts, second.getPrompts().prompts);
  assert.equal(first.getAgentsFiles().agentsFiles, second.getAgentsFiles().agentsFiles);
});

test("a worker's extension-contributed skill stays out of its neighbour's resources", async (t) => {
  const harness = await createCacheHarness({ workerExtensions: "load" });
  t.after(harness.cleanup);
  await seedSkill(harness.agentDir, "static-skill");
  // A skill dir no default scan finds, so only the worker that extends its resources sees it.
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
  // The very array the shared base reports, so a mutation of it would be visible below.
  const sharedSkills = first.getSkills().skills;

  first.extendResources({
    skillPaths: [
      { path: extraDir, metadata: { source: "test", scope: "temporary", origin: "top-level" } },
    ],
  });

  // The added skill reaches the worker that discovered it, and only that one.
  assert.deepEqual(skillNames(first), ["static-skill", "extra-skill"]);
  assert.deepEqual(skillNames(second), ["static-skill"]);
  // The shared base was not mutated: the neighbour still reads the whole static scan.
  assert.equal(second.getSkills().skills, sharedSkills);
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
  // The two scans are different results, each discovered for its own tree.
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
  // One static scan for the key, then one extension-only loader per worker: enabling extensions no
  // longer rescans the static files.
  assert.deepEqual(harness.loads, [key, `${key}|extensions`, `${key}|extensions`]);
  assert.deepEqual(harness.reloads, [key, `${key}|extensions`, `${key}|extensions`]);

  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  assert.notEqual(first, second);
  // Every static accessor reports the one discovery result both sessions read.
  assert.equal(first.getSkills().skills, second.getSkills().skills);
  assert.equal(first.getPrompts().prompts, second.getPrompts().prompts);
  assert.equal(first.getThemes().themes, second.getThemes().themes);
  assert.equal(first.getAgentsFiles().agentsFiles, second.getAgentsFiles().agentsFiles);
  assert.equal(first.getSystemPrompt(), second.getSystemPrompt());
  const agentsFiles = first.getAgentsFiles().agentsFiles;
  assert.equal(agentsFiles.length, 1);
  assert.match(agentsFiles[0].content, /Resource cache fixture guidance/);
  // A live extension instance and its state must never reach a second worker.
  assert.notEqual(first.getExtensions(), second.getExtensions());
  assert.deepEqual(second.getAppendSystemPrompt(), [roleBlock("w2", "inherit", harness.repo)]);
});

test("workers that load an allowlisted extension share one static discovery result", async (t) => {
  // An allowlist names per-worker extension instances, so only the static scan may be shared.
  const only = await mkdtemp(path.join(tmpdir(), "pi-swarm-cache-ext-"));
  t.after(() => rm(only, { recursive: true, force: true }));
  const extension = path.join(only, "extension.mjs");
  await writeFile(extension, "export default function activate() {}\n");
  const harness = await createCacheHarness({ workerExtensions: [extension] });
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  await spawnWorker(harness, "w2");

  const key = `${harness.repo}|${harness.agentDir}`;
  assert.deepEqual(harness.loads, [key, `${key}|extensions`, `${key}|extensions`]);
  const first = loaderOf(harness, "w1");
  const second = loaderOf(harness, "w2");
  assert.equal(first.getExtensions().extensions.length, 1);
  assert.equal(second.getExtensions().extensions.length, 1);
  assert.notEqual(first.getExtensions(), second.getExtensions());
  assert.equal(first.getSkills().skills, second.getSkills().skills);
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
    roleBlock("w1", "inherit", harness.repo),
  ]);
});

test("an append file the shared base discovers is stated once", async (t) => {
  const harness = await createCacheHarness({ workerExtensions: "load" });
  t.after(harness.cleanup);
  await writeFile(path.join(harness.agentDir, "APPEND_SYSTEM.md"), "global append guidance\n");

  await spawnWorker(harness, "w1");

  // The extension-only loader re-discovers the same file, so the composed prompt collapses it.
  assert.deepEqual(loaderOf(harness, "w1").getAppendSystemPrompt(), [
    "global append guidance\n",
    roleBlock("w1", "inherit", harness.repo),
  ]);
});

test("the role block states the shared swarm rules before its own identity", () => {
  const block = workerSystemPrompt({
    name: "w1",
    role: "worker",
    channels: [],
    spawner: "coordinator",
    workspace: { mode: "inherit", path: "/repo" },
  });
  const identity = block.indexOf('You are "w1"');
  assert.ok(identity >= 0, block);
  // The static rules are the same text for every worker, so they precede the per-worker fields.
  assert.ok(block.indexOf("Call swarm_wait to park") < identity, block);
  assert.ok(block.indexOf("Use post_message and read_board") < identity, block);
});

test("a reopened member reuses the base its swarm already loaded", async (t) => {
  const harness = await createCacheHarness({ idleTimeoutMs: 20 });
  t.after(harness.cleanup);

  await spawnWorker(harness, "w1");
  const suspended = harness.roster.get("w1");
  assert.ok(suspended !== undefined);
  await waitFor(
    () => harness.roster.get("w1")?.state,
    (state) => state === "stopped",
    "the suspended row",
  );
  const firstLoader = loaderOf(harness, "w1");
  const firstSession = harness.sessions.get("w1");
  assert.ok(firstSession !== undefined);

  harness.respond("back to work");
  await harness.runtime.post("coordinator", "@w1 back to work");
  await waitFor(
    () => harness.sessions.get("w1") !== firstSession,
    (reopened) => reopened,
    "the reopened session",
  );

  const key = `${harness.repo}|${harness.agentDir}`;
  assert.deepEqual(harness.loads, [key]);
  assert.deepEqual(harness.reloads, [key]);
  assert.deepEqual(harness.creations, ["w1", "w1"]);
  const reopened = loaderOf(harness, "w1");
  assert.notEqual(reopened, firstLoader);
  assert.equal(reopened.getAgentsFiles().agentsFiles, firstLoader.getAgentsFiles().agentsFiles);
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
  // The cache is this change's own export, so it is loaded here rather than at the top of the file:
  // the reuse tests above fail on their assertions at a revision that has no cache yet.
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

  // A second ask for a key reuses the loader, and two asks at once share the one scan in flight.
  const [first, second] = await Promise.all([
    cache.acquire(root, root, loader.bind(null, root)),
    cache.acquire(root, root, loader.bind(null, root)),
  ]);
  assert.equal(first, second);
  assert.deepEqual(built, [root]);
  assert.equal(await cache.acquire(root, root, loader.bind(null, root)), first);
  assert.deepEqual(built, [root]);

  // A different `(cwd, agentDir)` is a different discovery result.
  await cache.acquire(other, root, loader.bind(null, other));
  assert.deepEqual(built, [root, other]);

  // `shutdown()` clears through here, so a worker after a teardown loads again.
  cache.clear();
  const afterClear = await cache.acquire(root, root, loader.bind(null, root));
  assert.notEqual(afterClear, first);
  assert.deepEqual(built, [root, other, root]);

  // A load that fails leaves no entry behind: the next worker retries instead of inheriting it.
  await assert.rejects(
    cache.acquire(other, root, async () => {
      throw new Error("the disk went away");
    }),
    /the disk went away/,
  );
  await cache.acquire(other, root, loader.bind(null, other));
  assert.deepEqual(built, [root, other, root, other]);
});

/** Poll for an asynchronous effect a turn's settle writes after the session reports itself idle. */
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
