import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";

/**
 * Release smoke test: the built package, loaded by a real `pi` process on a fresh profile, must
 * mount `dist/extension/index.js` and report no extension diagnostics.
 *
 * The checks run in RPC mode because `get_commands` proves the entry actually mounted without
 * calling a model, which `--mode json` would need to reach the same point. Three artifacts are
 * covered: `-e .` loads the checkout, the `npm pack` listing proves the published tarball ships the
 * entry, and `pi install` loads the package manifest, which is where Pi computes the
 * `peerDependencies` warning. Installing a directory never packs it, so the listing check is what
 * covers what npm actually publishes.
 */

const run = promisify(execFile);

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const distEntry = path.join(repoRoot, "dist", "extension", "index.js");
const packedEntry = path.join("dist", "extension", "index.js");
const piBin = process.env.PI_SMOKE_PI ?? "pi";
const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
/** Without `pi` the file fails, so a release never passes on an unverified entry; set this to skip. */
const SKIP_ENV = "PI_SWARM_SKIP_RELEASE_SMOKE";

const RPC_TIMEOUT_MS = 60_000;

type CommandEntry = {
  name: string;
  source: string;
  sourceInfo?: { path: string; origin: string };
};

type RpcRecord = {
  type: string;
  command?: string;
  success?: boolean;
  error?: string;
  data?: { commands?: CommandEntry[] };
};

let workDir = "";
let unavailable: string | undefined;

const detail = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const output = error as { stdout?: string; stderr?: string };
  return [error.message, output.stdout, output.stderr].filter(Boolean).join("\n").trim();
};

/** A profile with nothing installed and no settings, as a first-time user of the package has. */
const childEnv = (agentDir: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("PI_")) {
      env[key] = value;
    }
  }
  return {
    ...env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
};

const freshAgentDir = async (label: string): Promise<string> => {
  const dir = path.join(workDir, `agent-${label}`);
  await mkdir(dir, { recursive: true });
  return dir;
};

/** The artifact under test is `dist/`, so build it here rather than trusting whatever is checked out. */
const buildArtifact = async (): Promise<void> => {
  try {
    await run(npmBin, ["run", "build"], { cwd: repoRoot });
  } catch (error) {
    throw new Error(
      `npm run build failed, so there is no release artifact to smoke-test:\n${detail(error)}`,
    );
  }
};

const installPackage = async (agentDir: string, source: string): Promise<void> => {
  try {
    await run(piBin, ["install", source], { cwd: repoRoot, env: childEnv(agentDir) });
  } catch (error) {
    throw new Error(`pi install ${source} failed:\n${detail(error)}`);
  }
};

const parseRecord = (line: string): RpcRecord => {
  try {
    return JSON.parse(line) as RpcRecord;
  } catch {
    throw new Error(`pi --mode rpc wrote a line that is not JSON: ${line}`);
  }
};

/** Ask a fresh `pi` process for its commands, then let it exit by closing its RPC stdin. */
const askCommands = async (
  agentDir: string,
  extraArgs: readonly string[] = [],
): Promise<{ records: RpcRecord[]; stderr: string }> => {
  const child = spawn(piBin, ["--mode", "rpc", "--offline", ...extraArgs], {
    cwd: repoRoot,
    env: childEnv(agentDir),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const { stdin, stdout, stderr } = child;
  assert.ok(stdin && stdout && stderr, "pi --mode rpc did not provide all three pipes");
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");

  const records: RpcRecord[] = [];
  let pendingLine = "";
  let diagnostics = "";
  let answered = false;

  const closed = new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `pi --mode rpc did not answer get_commands within ${RPC_TIMEOUT_MS} ms; stderr:\n${diagnostics}`,
        ),
      );
    }, RPC_TIMEOUT_MS);
    stdout.on("data", (chunk: string) => {
      pendingLine += chunk;
      for (
        let newline = pendingLine.indexOf("\n");
        newline >= 0;
        newline = pendingLine.indexOf("\n")
      ) {
        const line = pendingLine.slice(0, newline).trim();
        pendingLine = pendingLine.slice(newline + 1);
        if (line !== "") {
          records.push(parseRecord(line));
        }
      }
      if (
        !answered &&
        records.some((record) => record.type === "response" && record.command === "get_commands")
      ) {
        answered = true;
        stdin.end();
      }
    });
    stderr.on("data", (chunk: string) => {
      diagnostics += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === null) {
        reject(new Error(`pi --mode rpc ended on ${signal}; stderr:\n${diagnostics}`));
        return;
      }
      resolve(code);
    });
  });

  stdin.write(`${JSON.stringify({ type: "get_commands" })}\n`);
  const exitCode = await closed;
  assert.equal(exitCode, 0, `pi --mode rpc exited ${exitCode}; stderr:\n${diagnostics}`);
  return { records, stderr: diagnostics };
};

/** The published tarball's file list, which is what `files` in package.json decides. */
const packedFiles = async (): Promise<string[]> => {
  try {
    const { stdout } = await run(npmBin, ["pack", "--pack-destination", workDir, "--json"], {
      cwd: repoRoot,
    });
    const [tarball] = JSON.parse(stdout) as { files: { path: string }[] }[];
    assert.ok(tarball, `npm pack listed no tarball:\n${stdout}`);
    return tarball.files.map((file) => file.path);
  } catch (error) {
    throw new Error(`npm pack failed:\n${detail(error)}`);
  }
};

/** Pi prints startup diagnostics on stderr; an extension problem is an `Error:` or `Warning:` line naming one. */
const extensionDiagnostics = (stderr: string): string[] =>
  stderr
    .split("\n")
    .map((line) => stripVTControlCharacters(line).trim())
    .filter((line) => /^(?:Error|Warning): /.test(line) && /extension/i.test(line));

const commandsOf = (records: RpcRecord[]): CommandEntry[] => {
  const response = records.find(
    (record) => record.type === "response" && record.command === "get_commands",
  );
  assert.ok(response, `pi answered no get_commands request; records: ${JSON.stringify(records)}`);
  assert.equal(
    response.success,
    true,
    `get_commands failed: ${response.error ?? "no error given"}`,
  );
  const commands = response.data?.commands;
  assert.ok(Array.isArray(commands), "get_commands returned no command list");
  return commands;
};

const swarmCommand = (records: RpcRecord[]): CommandEntry => {
  const commands = commandsOf(records);
  const swarm = commands.find((command) => command.name === "swarm");
  assert.ok(
    swarm,
    `the built entry registered no /swarm command; commands: ${JSON.stringify(commands.map((command) => command.name))}`,
  );
  assert.equal(swarm.source, "extension", "the /swarm command did not come from an extension");
  return swarm;
};

const requiresPi = (t: TestContext): boolean => {
  if (unavailable === undefined) {
    return true;
  }
  t.skip(unavailable);
  return false;
};

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "pi-swarm-release-smoke-"));
  try {
    await run(piBin, ["--version"]);
  } catch (error) {
    const message = `the pi CLI could not run (${detail(error)}); put pi 1.7 on PATH or set PI_SMOKE_PI`;
    if (process.env[SKIP_ENV] === "1") {
      unavailable = `${message}, and ${SKIP_ENV}=1 skips the release smoke test`;
      return;
    }
    throw new Error(`${message}, or set ${SKIP_ENV}=1 to skip the release smoke test`);
  }
  await buildArtifact();
});

after(async () => {
  if (workDir !== "") {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("pi -e . mounts the built entry on a fresh profile without extension diagnostics", async (t) => {
  if (!requiresPi(t)) {
    return;
  }
  const { records, stderr } = await askCommands(await freshAgentDir("local"), ["-e", "."]);

  assert.deepEqual(
    extensionDiagnostics(stderr),
    [],
    `pi reported extension diagnostics:\n${stderr}`,
  );
  assert.equal(swarmCommand(records).sourceInfo?.path, distEntry);
});

test("the published tarball ships the entry that pi install then loads", async (t) => {
  if (!requiresPi(t)) {
    return;
  }
  const packed = await packedFiles();
  assert.ok(
    packed.includes(packedEntry),
    `the published tarball does not ship ${packedEntry}; it lists: ${JSON.stringify(packed)}`,
  );
  // The maps point at src/, which is not published, so they would only weigh the tarball down.
  assert.deepEqual(
    packed.filter((file) => file.endsWith(".map")),
    [],
  );

  const agentDir = await freshAgentDir("installed");
  await installPackage(agentDir, repoRoot);
  const { records, stderr } = await askCommands(agentDir);

  assert.deepEqual(
    extensionDiagnostics(stderr),
    [],
    `pi reported extension diagnostics:\n${stderr}`,
  );
  const swarm = swarmCommand(records);
  assert.equal(swarm.sourceInfo?.path, distEntry);
  assert.equal(swarm.sourceInfo?.origin, "package", "pi loaded the entry outside the package");
});

test("a package that declares a host package in dependencies is reported", async (t) => {
  if (!requiresPi(t)) {
    return;
  }
  // The control for the warning check above: this fixture is the violation that check must catch.
  const fixture = path.join(workDir, "host-package-in-dependencies");
  await mkdir(fixture, { recursive: true });
  await writeFile(
    path.join(fixture, "package.json"),
    `${JSON.stringify(
      {
        name: "pi-swarm-smoke-fixture",
        version: "1.0.0",
        type: "module",
        pi: { extensions: ["./index.js"] },
        dependencies: { "@earendil-works/pi-ai": "*" },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(fixture, "index.js"), "export default function smokeFixture() {}\n");

  const agentDir = await freshAgentDir("violation");
  await installPackage(agentDir, fixture);
  const { stderr } = await askCommands(agentDir);

  assert.notDeepEqual(
    extensionDiagnostics(stderr),
    [],
    "pi reported no warning for a host package in dependencies",
  );
  assert.match(stderr, /peerDependencies/);
});
