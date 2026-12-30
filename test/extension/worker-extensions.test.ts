import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { workerExtensionLoaderOptions } from "../../src/runtime/worker-session.ts";
import { createExtensionHarness, type ExtensionHarness } from "./fixture.ts";

test("workerExtensions maps load, none, and path arrays without granting host-wide discovery by default", () => {
  assert.deepEqual(workerExtensionLoaderOptions(undefined), { noExtensions: true });
  assert.deepEqual(workerExtensionLoaderOptions("none"), { noExtensions: true });
  assert.deepEqual(workerExtensionLoaderOptions([]), { noExtensions: true });
  assert.deepEqual(workerExtensionLoaderOptions("load"), { noExtensions: false });
  assert.deepEqual(workerExtensionLoaderOptions(["/opt/dev.js"]), {
    noExtensions: true,
    additionalExtensionPaths: ["/opt/dev.js"],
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

test("a worker defaults to none and skips host extensions unless workerExtensions is load", async (t) => {
  const control = await createExtensionHarness({ workerExtensions: "load" });
  t.after(control.cleanup);
  await installProbe(path.join(control.agentDir, "extensions", "host-probe.ts"), "host");

  const controlLog = await spawnWorkerAndReadLog(control);
  assert.deepEqual(controlLog, ["host"]);

  const isolated = await createExtensionHarness({ workerExtensions: "none" });
  t.after(isolated.cleanup);
  await installProbe(path.join(isolated.agentDir, "extensions", "host-probe.ts"), "host");

  const isolatedLog = await spawnWorkerAndReadLog(isolated);
  assert.deepEqual(isolatedLog, []);

  const selectedPath = path.join(isolated.base, "selected-probe.ts");
  await installProbe(selectedPath, "selected");
  const selective = await createExtensionHarness({ workerExtensions: [selectedPath] });
  t.after(selective.cleanup);
  await installProbe(path.join(selective.agentDir, "extensions", "host-probe.ts"), "host");

  const selectiveLog = await spawnWorkerAndReadLog(selective);
  assert.deepEqual(selectiveLog, ["selected"]);
});
