import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { isWorkerSpawn } from "../../src/runtime/spawn-context.ts";
import { createSpawnHarness, worktrees } from "../runtime/spawn-fixture.ts";

const MODEL = "faux/faux-1";

/** The probe's log; `Symbol.for` keeps one log even when jiti re-evaluates the probe in another cwd. */
const PROBE_KEY = Symbol.for("pi-swarm.test.extensionProbe");

type ProbeLog = string[];

const probeLog = (): ProbeLog =>
  ((globalThis as unknown as Record<symbol, ProbeLog | undefined>)[PROBE_KEY] ??= []);

const entryPath = fileURLToPath(new URL("../../src/extension/index.ts", import.meta.url));

/**
 * A host extension, discovered the way a real one is, that calls the package entry exactly as Pi
 * does and records what the entry registers. The module body records its own load, so a test can
 * tell "the worker never loaded the extension" apart from "the entry short-circuited".
 */
const probeSource = (): string => `
import entry from ${JSON.stringify(entryPath)};

const key = Symbol.for("pi-swarm.test.extensionProbe");
const record = (line) => {
  const log = (globalThis[key] ??= []);
  log.push(line);
};

record("load");

const REGISTRARS = new Set(["registerTool", "registerCommand", "on"]);

export default (pi) => {
  const probe = new Proxy(pi, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (!REGISTRARS.has(property)) return value.bind(target);
      return (...args) => {
        const first = args[0];
        const name =
          property === "registerTool"
            ? first.name
            : property === "registerCommand"
              ? first
              : String(first);
        record(\`\${property}:\${name}\`);
        return Reflect.apply(value, target, args);
      };
    },
  });
  entry(probe);
};
`;

const installProbe = async (agentDir: string): Promise<void> => {
  const dir = path.join(agentDir, "extensions");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "pi-swarm-probe.ts"), probeSource());
};

test("a worker that loads its host's extensions never mounts pi-swarm", async (t) => {
  const harness = await createSpawnHarness({ workerExtensions: "load" });
  t.after(harness.cleanup);
  await installProbe(harness.agentDir);

  // The entry short-circuit reads `getAgentDir()`, so pin the host directory the worker reports.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = harness.agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });

  const log = probeLog();
  log.length = 0;

  harness.respond([fauxAssistantMessage("acknowledged")]);
  await harness.orchestrator.add("coordinator", {
    name: "w1",
    brief: "work",
    model: MODEL,
    workspace: "share",
  });
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined, "the worker session was not created");
  await session.waitForIdle();

  const [worktree] = await worktrees(harness.repo);
  assert.ok(worktree !== undefined, "the share worker has no worktree");
  assert.equal(harness.options.get("w1")?.cwd, worktree);
  assert.notEqual(worktree, harness.repo, "the worker must run in another cwd");

  // The probe proves the worker's loader did discover and evaluate the extension file, so an empty
  // registration log below is the entry's guard at work, not an extension that never loaded.
  assert.ok(
    log.includes("load"),
    `the worker never loaded the extension; probe log: ${JSON.stringify(log)}`,
  );
  assert.deepEqual(
    log.filter((line) => line !== "load"),
    [],
    `pi-swarm mounted inside the worker: ${JSON.stringify(log)}`,
  );
  assert.equal(isWorkerSpawn(), false, "the spawn context outlived the spawn");
});
