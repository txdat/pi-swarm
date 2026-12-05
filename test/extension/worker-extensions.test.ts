import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { workerExtensionLoaderOptions } from "../../src/runtime/worker-session.ts";
import {
  createExtensionHarness,
  type ExtensionHarness,
  type ExtensionHarnessOptions,
} from "./fixture.ts";

test("the allowlist maps to the loader options without granting host-wide discovery", () => {
  // Each case is compared whole, so a stray key or a missing allowlist fails it.
  assert.deepEqual(workerExtensionLoaderOptions(undefined), { noExtensions: false });
  assert.deepEqual(workerExtensionLoaderOptions("load"), { noExtensions: false });
  assert.deepEqual(workerExtensionLoaderOptions("none"), { noExtensions: true });
  assert.deepEqual(workerExtensionLoaderOptions([]), { noExtensions: true });
  assert.deepEqual(workerExtensionLoaderOptions(["/opt/one.js", "/opt/two.js"]), {
    noExtensions: true,
    additionalExtensionPaths: ["/opt/one.js", "/opt/two.js"],
  });
  // A repeated path keeps the place its first occurrence declared and is listed once.
  assert.deepEqual(workerExtensionLoaderOptions(["/opt/one.js", "/opt/two.js", "/opt/one.js"]), {
    noExtensions: true,
    additionalExtensionPaths: ["/opt/one.js", "/opt/two.js"],
  });
});

/** The probes' log; `Symbol.for` keeps one log even when a loader evaluates a probe again. */
const PROBE_KEY = Symbol.for("pi-swarm.test.workerExtensionsProbe");

const probeLog = (): string[] =>
  ((globalThis as unknown as Record<symbol, string[] | undefined>)[PROBE_KEY] ??= []);

/**
 * An extension file that records its own load, so a test can tell whether a worker session's loader
 * evaluated it. The body ignores a second evaluation of the same file, which a reload can cause.
 */
const probeSource = (tag: string): string => `
const key = Symbol.for("pi-swarm.test.workerExtensionsProbe");
const log = (globalThis[key] ??= []);
if (!log.includes(${JSON.stringify(tag)})) log.push(${JSON.stringify(tag)});
`;

const installProbe = async (file: string, tag: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, probeSource(tag));
};

/** Spawn one worker through the extension and return what its session's loader evaluated. */
const spawnWorkerAndReadLog = async (harness: ExtensionHarness): Promise<string[]> => {
  probeLog().length = 0;
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  return [...probeLog()];
};

test("a worker spawned with an allowlist loads it and skips host-wide discovery", async (t) => {
  // The control harness loads the host's extensions, which proves the fixture can see discovery at
  // all: without that, the allowlist's empty `host` entry below would prove nothing.
  const control = await createExtensionHarness({ workerExtensions: "load" });
  t.after(control.cleanup);
  await installProbe(path.join(control.agentDir, "extensions", "host-probe.ts"), "host");

  const controlLog = await spawnWorkerAndReadLog(control);
  assert.deepEqual(
    controlLog,
    ["host"],
    `the control worker did not discover the host's extension: ${JSON.stringify(controlLog)}`,
  );

  // The allowlisted probe lives under the harness's own base directory, which exists only once the
  // harness is created, so the option is set on the object the harness reads it from at start.
  const allowlistOptions: ExtensionHarnessOptions = {};
  const allowlisted = await createExtensionHarness(allowlistOptions);
  t.after(allowlisted.cleanup);
  const allowedProbe = path.join(allowlisted.base, "allowed", "allowed-probe.ts");
  await installProbe(allowedProbe, "allowed");
  await installProbe(path.join(allowlisted.agentDir, "extensions", "host-probe.ts"), "host");
  allowlistOptions.workerExtensions = [allowedProbe];

  const allowlistedLog = await spawnWorkerAndReadLog(allowlisted);
  assert.deepEqual(
    allowlistedLog,
    ["allowed"],
    `the allowlisted worker loaded the wrong extensions: ${JSON.stringify(allowlistedLog)}`,
  );
});
