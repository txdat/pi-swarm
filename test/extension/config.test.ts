import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadUserSettings, resolveSettings, USER_CONFIG_FILE } from "../../src/extension/index.ts";
import type { WatchdogScheduler } from "../../src/extension/watchdog.ts";
import { DEFAULT_ACP_AGENTS, mergeAcpAgents } from "../../src/runtime/acp-registry.ts";
import { coordinator, createExtensionHarness, member, writeRoster } from "./fixture.ts";

const fakeScheduler = (timers: { ms: number }[]): WatchdogScheduler => ({
  setInterval: (_callback, ms) => {
    const handle = { id: timers.length + 1 };
    timers.push({ ms });
    return handle;
  },
  clearInterval: () => undefined,
});

const agentDirWith = async (text: string | null): Promise<{ dir: string; cleanup: () => void }> => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-config-"));
  if (text !== null) await writeFile(path.join(dir, USER_CONFIG_FILE), text);
  return { dir, cleanup: () => void rm(dir, { recursive: true, force: true }) };
};

test("a user file sets the settings the extension runs with", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef }),
    member("monitor", { state: "waiting" }),
    member("w1", { state: "stopped" }),
  ]);
  await writeFile(
    path.join(harness.agentDir, USER_CONFIG_FILE),
    JSON.stringify({ watchdogIntervalMs: 1234 }),
  );

  const timers: { ms: number }[] = [];
  await harness.start({ watchdog: { scheduler: fakeScheduler(timers) } });

  assert.deepEqual(
    timers.map((timer) => timer.ms),
    [1234],
  );
});

test("a host setting overrides the user file and defaults workerExtensions to none", async (t) => {
  const empty = await agentDirWith(null);
  t.after(empty.cleanup);
  const file = await agentDirWith(
    JSON.stringify({
      maxLiveWorkers: 3,
      shutdownTimeoutMs: 1500,
      watchdogIntervalMs: 900,
      showBanner: true,
      debug: true,
    }),
  );
  t.after(file.cleanup);

  const loaded = await loadUserSettings(file.dir);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.settings, {
    maxLiveWorkers: 3,
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 900,
    showBanner: true,
    debug: true,
  });
  assert.deepEqual(await loadUserSettings(empty.dir), { settings: {}, warnings: [] });

  assert.deepEqual(resolveSettings({ maxLiveWorkers: 6 }, loaded.settings), {
    maxLiveWorkers: 6,
    workerExtensions: "none",
    workerSkills: "none",
    workerContextFiles: "none",
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 900,
    showBanner: true,
    debug: true,
  });
  assert.deepEqual(resolveSettings({ workerExtensions: "load" }, loaded.settings), {
    maxLiveWorkers: 3,
    workerExtensions: "load",
    workerSkills: "none",
    workerContextFiles: "none",
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 900,
    showBanner: true,
    debug: true,
  });
  assert.deepEqual(resolveSettings({ watchdogIntervalMs: 50 }, loaded.settings), {
    maxLiveWorkers: 3,
    workerExtensions: "none",
    workerSkills: "none",
    workerContextFiles: "none",
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 50,
    showBanner: true,
    debug: true,
  });
  assert.deepEqual(resolveSettings({ showBanner: false, debug: false }, loaded.settings), {
    maxLiveWorkers: 3,
    workerExtensions: "none",
    workerSkills: "none",
    workerContextFiles: "none",
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 900,
    showBanner: false,
    debug: false,
  });
});

test("a malformed file or non-object JSON warns once and keeps defaults", async (t) => {
  const malformed = await agentDirWith('{ "maxLiveWorkers": 4');
  t.after(malformed.cleanup);
  const arrayDoc = await agentDirWith("[]");
  t.after(arrayDoc.cleanup);

  const loadedMalformed = await loadUserSettings(malformed.dir);
  assert.deepEqual(loadedMalformed.settings, {});
  assert.equal(loadedMalformed.warnings.length, 1);
  assert.match(loadedMalformed.warnings[0], /pi-swarm\.json/);

  const loadedArray = await loadUserSettings(arrayDoc.dir);
  assert.deepEqual(loadedArray.settings, {});
  assert.equal(loadedArray.warnings.length, 1);
  assert.match(loadedArray.warnings[0], /JSON object/);
});

test("an unknown key or wrong type warns while valid sibling keys and defaults keep working", async (t) => {
  const dir = await agentDirWith(
    JSON.stringify({
      maxLiveWorkers: 2,
      maxLiveWorker: 9,
      workerExtensions: "all",
      shutdownTimeoutMs: -1,
      watchdogIntervalMs: 0,
      showBanner: "yes",
      debug: "yes",
    }),
  );
  t.after(dir.cleanup);

  const loaded = await loadUserSettings(dir.dir);
  assert.deepEqual(loaded.settings, { maxLiveWorkers: 2 });
  assert.deepEqual(
    loaded.warnings.map((warning) => warning.replace(/^[^:]+: /, "")),
    [
      'ignoring "maxLiveWorker": unknown key',
      'ignoring "shutdownTimeoutMs": expected a positive integer',
      'ignoring "watchdogIntervalMs": expected a positive integer',
      'ignoring "showBanner": expected true or false',
      'ignoring "debug": expected true or false',
      'ignoring "workerExtensions": expected "load", "none", or an array of non-empty paths',
    ],
  );
});

test("workerExtensions accepts an array of extension paths in pi-swarm.json", async (t) => {
  const dir = await agentDirWith(
    JSON.stringify({ workerExtensions: ["/opt/dev.js", "/opt/a.js"] }),
  );
  t.after(dir.cleanup);

  const loaded = await loadUserSettings(dir.dir);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.settings, { workerExtensions: ["/opt/dev.js", "/opt/a.js"] });
  assert.deepEqual(resolveSettings({}, loaded.settings).workerExtensions, [
    "/opt/dev.js",
    "/opt/a.js",
  ]);
  assert.deepEqual(
    resolveSettings({ workerExtensions: ["/opt/override.js"] }, loaded.settings).workerExtensions,
    ["/opt/override.js"],
  );
});

test("invalid workerExtensions warns in TUI and falls back to none", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeFile(
    path.join(harness.agentDir, USER_CONFIG_FILE),
    JSON.stringify({ workerExtensions: [""] }),
  );

  const instance = await harness.start({ mode: "tui" });
  const reported = instance.uiCalls.notify.find(([msg]) => msg.includes("workerExtensions"));
  assert.ok(reported !== undefined, JSON.stringify(instance.uiCalls.notify));
  assert.equal(reported[1], "warning");
  assert.ok(instance.pi.tools.has("swarm"));
});

test("a bad user file is reported where the user can see it and the swarm still binds", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeFile(path.join(harness.agentDir, USER_CONFIG_FILE), "{ not json");

  const instance = await harness.start({ mode: "tui" });

  const reported = instance.uiCalls.notify.find(([message]) => message.includes("pi-swarm.json"));
  assert.ok(reported !== undefined, JSON.stringify(instance.uiCalls.notify));
  assert.equal(reported[1], "warning");
  assert.ok(instance.pi.tools.has("swarm"));
  assert.equal(
    instance.uiCalls.notify.some(([, type]) => type === "error"),
    false,
  );
});

test("acpAgents settings validate entries, merge whole profiles per agent, and keep the built-in agy profile", async (t) => {
  const dir = await agentDirWith(
    JSON.stringify({
      acpAgents: {
        claude: { command: ["claude-acp"], thinkingConfigId: "effort" },
        codex: { command: ["codex-acp"], systemPromptMode: "prepend" },
        badCmd: { command: [] },
        badArg: { command: ["x", ""] },
        badSpace: { command: ["x", "   "] },
        "Bad Name": { command: ["x"] },
        badMode: { command: ["x"], systemPromptMode: "other" },
      },
    }),
  );
  t.after(dir.cleanup);
  const arrayDir = await agentDirWith(JSON.stringify({ acpAgents: [] }));
  t.after(arrayDir.cleanup);

  const loaded = await loadUserSettings(dir.dir);
  assert.deepEqual(Object.keys(loaded.settings.acpAgents ?? {}).sort(), ["claude", "codex"]);
  assert.deepEqual(loaded.settings.acpAgents?.claude, {
    command: ["claude-acp"],
    thinkingConfigId: "effort",
  });
  assert.deepEqual(loaded.settings.acpAgents?.codex, {
    command: ["codex-acp"],
    systemPromptMode: "prepend",
  });
  assert.equal(loaded.warnings.length, 5);
  assert.ok(loaded.warnings.some((warning) => warning.includes("badCmd")));
  assert.ok(loaded.warnings.some((warning) => warning.includes("badArg")));
  assert.ok(loaded.warnings.some((warning) => warning.includes("badSpace")));
  assert.ok(loaded.warnings.some((warning) => warning.includes("Bad Name")));
  assert.ok(loaded.warnings.some((warning) => warning.includes("badMode")));

  const resolved = resolveSettings(
    { acpAgents: { claude: { command: ["claude-override"] } } },
    loaded.settings,
  );
  assert.deepEqual(resolved.acpAgents, {
    claude: { command: ["claude-override"] },
    codex: { command: ["codex-acp"], systemPromptMode: "prepend" },
  });

  const merged = mergeAcpAgents(resolved.acpAgents);
  assert.deepEqual(merged.agy, DEFAULT_ACP_AGENTS.agy);
  assert.deepEqual(merged.codex, { command: ["codex-acp"], systemPromptMode: "prepend" });
  assert.deepEqual(merged.claude, { command: ["claude-override"] });
  assert.equal("thinkingConfigId" in (merged.claude ?? {}), false);

  assert.equal(Object.hasOwn(resolveSettings({}, {}), "acpAgents"), false);
  const loadedArray = await loadUserSettings(arrayDir.dir);
  assert.equal(loadedArray.warnings.length, 1);
  assert.ok(loadedArray.warnings[0]?.includes("acpAgents"));
  assert.equal(Object.hasOwn(loadedArray.settings, "acpAgents"), false);
});

test("workerSkills, workerContextFiles, and workerThinkingLevel parse, warn on invalid, and reach worker sessions", async (t) => {
  const validDir = await agentDirWith(
    JSON.stringify({
      workerSkills: "inherit",
      workerContextFiles: "inherit",
      workerThinkingLevel: "high",
    }),
  );
  t.after(validDir.cleanup);
  const loaded = await loadUserSettings(validDir.dir);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.settings, {
    workerSkills: "inherit",
    workerContextFiles: "inherit",
    workerThinkingLevel: "high",
  });
  assert.deepEqual(resolveSettings({}, loaded.settings), {
    workerExtensions: "none",
    workerSkills: "inherit",
    workerContextFiles: "inherit",
    workerThinkingLevel: "high",
  });

  const invalidDir = await agentDirWith(
    JSON.stringify({
      workerSkills: "all",
      workerContextFiles: true,
      workerThinkingLevel: "turbo",
    }),
  );
  t.after(invalidDir.cleanup);
  const bad = await loadUserSettings(invalidDir.dir);
  assert.deepEqual(bad.settings, {});
  assert.equal(bad.warnings.length, 3);

  const recordedOptions: Record<string, unknown>[] = [];
  const harness = await createExtensionHarness({
    beforeSession: (request) => {
      recordedOptions.push(request.options as unknown as Record<string, unknown>);
    },
  });
  t.after(harness.cleanup);
  await writeFile(
    path.join(harness.agentDir, USER_CONFIG_FILE),
    JSON.stringify({ workerThinkingLevel: "low" }),
  );
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  harness.respond([fauxAssistantMessage("ready")]);
  const instance = await harness.start();
  await instance.call("swarm", {
    action: "add",
    name: "w1",
    brief: "work",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  assert.equal(recordedOptions[0]?.thinkingLevel, "low");
});

test("acpAgents steer accepts inject and queue, defaults an omitted steer to inject, and warns on cancel and other invalid values", async (t) => {
  const dir = await agentDirWith(
    JSON.stringify({
      acpAgents: {
        q: { command: ["x"], steer: "queue" },
        inj: { command: ["x"], steer: "inject" },
        def: { command: ["x"] },
        old: { command: ["x"], steer: "cancel" },
        bad: { command: ["x"], steer: "abort" },
      },
    }),
  );
  t.after(dir.cleanup);

  const loaded = await loadUserSettings(dir.dir);
  assert.equal((DEFAULT_ACP_AGENTS.agy as { steer?: string } | undefined)?.steer, "inject");
  assert.deepEqual(Object.keys(loaded.settings.acpAgents ?? {}).sort(), ["def", "inj", "q"]);
  assert.deepEqual(loaded.settings.acpAgents?.q, { command: ["x"], steer: "queue" });
  assert.deepEqual(loaded.settings.acpAgents?.inj, { command: ["x"], steer: "inject" });
  assert.deepEqual(loaded.settings.acpAgents?.def, { command: ["x"] });
  assert.equal(loaded.warnings.length, 2, JSON.stringify(loaded.warnings));
  for (const agent of ["old", "bad"]) {
    const warning = loaded.warnings.find((entry) => entry.includes(agent));
    assert.ok(warning !== undefined, JSON.stringify(loaded.warnings));
    assert.ok(warning.includes("steer"), warning);
  }
});
