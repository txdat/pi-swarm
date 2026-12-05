import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadUserSettings, resolveSettings, USER_CONFIG_FILE } from "../../src/extension/config.ts";
import type { WatchdogScheduler } from "../../src/extension/watchdog.ts";
import { coordinator, createExtensionHarness, member, writeRoster } from "./fixture.ts";

const fakeScheduler = (timers: { ms: number }[]): WatchdogScheduler => ({
  setInterval: (_callback, ms) => {
    const handle = { id: timers.length + 1 };
    timers.push({ ms });
    return handle;
  },
  clearInterval: () => undefined,
});

/** One agent directory holding `pi-swarm.json` with the given text, or no file when text is null. */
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
    member("w1", { state: "stopped" }),
  ]);
  await writeFile(
    path.join(harness.agentDir, USER_CONFIG_FILE),
    JSON.stringify({ watchdog: { intervalMs: 1234 } }),
  );

  // A restored swarm with a worker row is active, so the watchdog schedules its one interval.
  const timers: { ms: number }[] = [];
  await harness.start({ watchdog: { scheduler: fakeScheduler(timers) } });

  // Only the file can carry this interval: the host passed no explicit one, so a default 60000
  // here means the extension never read the file.
  assert.deepEqual(
    timers.map((timer) => timer.ms),
    [1234],
  );
});

test("a host setting overrides the user file and a missing file keeps the defaults", async (t) => {
  const empty = await agentDirWith(null);
  t.after(empty.cleanup);
  const file = await agentDirWith(
    JSON.stringify({ maxLiveWorkers: 3, shutdownTimeoutMs: 1500, watchdog: { intervalMs: 900 } }),
  );
  t.after(file.cleanup);

  const loaded = await loadUserSettings(file.dir);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.settings, {
    maxLiveWorkers: 3,
    shutdownTimeoutMs: 1500,
    watchdog: { intervalMs: 900 },
  });
  assert.deepEqual(await loadUserSettings(empty.dir), { settings: {}, warnings: [] });

  // A host value wins field by field; a field it leaves out still comes from the file.
  assert.deepEqual(resolveSettings({ maxLiveWorkers: 6 }, loaded.settings), {
    maxLiveWorkers: 6,
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 900,
  });
  assert.deepEqual(resolveSettings({}, loaded.settings), {
    maxLiveWorkers: 3,
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 900,
  });
  assert.deepEqual(resolveSettings({ watchdog: { intervalMs: 50 } }, loaded.settings), {
    maxLiveWorkers: 3,
    shutdownTimeoutMs: 1500,
    watchdogIntervalMs: 50,
  });
});

test("an idle timeout is read as a non-negative integer and 0 means never", async (t) => {
  const duration = await agentDirWith(JSON.stringify({ maxLiveWorkers: 2, idleTimeoutMs: 250 }));
  t.after(duration.cleanup);
  const off = await agentDirWith(JSON.stringify({ idleTimeoutMs: 0 }));
  t.after(off.cleanup);
  const negative = await agentDirWith(JSON.stringify({ maxLiveWorkers: 2, idleTimeoutMs: -5 }));
  t.after(negative.cleanup);
  const text = await agentDirWith(JSON.stringify({ idleTimeoutMs: "250" }));
  t.after(text.cleanup);

  const loaded = await loadUserSettings(duration.dir);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.settings, { maxLiveWorkers: 2, idleTimeoutMs: 250 });
  assert.deepEqual(resolveSettings({}, loaded.settings), {
    maxLiveWorkers: 2,
    idleTimeoutMs: 250,
  });
  // The host's own value wins, so it can force `never` over a file that sets a duration.
  assert.deepEqual(resolveSettings({ idleTimeoutMs: 0 }, loaded.settings), {
    maxLiveWorkers: 2,
    idleTimeoutMs: 0,
  });

  const disabled = await loadUserSettings(off.dir);
  assert.deepEqual(disabled, { settings: { idleTimeoutMs: 0 }, warnings: [] });
  assert.deepEqual(resolveSettings({}, disabled.settings), { idleTimeoutMs: 0 });

  const rejected = 'pi-swarm.json: ignoring "idleTimeoutMs": expected a non-negative integer';
  const belowZero = await loadUserSettings(negative.dir);
  assert.deepEqual(belowZero, { settings: { maxLiveWorkers: 2 }, warnings: [rejected] });
  const quoted = await loadUserSettings(text.dir);
  assert.deepEqual(quoted, { settings: {}, warnings: [rejected] });
});

test("a malformed file is reported once and leaves every setting at its default", async (t) => {
  const dir = await agentDirWith('{ "maxLiveWorkers": 4');
  t.after(dir.cleanup);

  const loaded = await loadUserSettings(dir.dir);

  assert.deepEqual(loaded.settings, {});
  assert.equal(loaded.warnings.length, 1);
  assert.match(loaded.warnings[0], /pi-swarm\.json/);
});

test("a document that is not an object is reported", async (t) => {
  const dir = await agentDirWith("[]");
  t.after(dir.cleanup);

  const loaded = await loadUserSettings(dir.dir);

  assert.deepEqual(loaded.settings, {});
  assert.equal(loaded.warnings.length, 1);
  assert.match(loaded.warnings[0], /JSON object/);
});

test("an unknown key is reported while the keys beside it apply", async (t) => {
  const dir = await agentDirWith(
    JSON.stringify({ maxLiveWorkers: 2, maxLiveWorker: 9, watchdog: { intervalMs: 10, every: 5 } }),
  );
  t.after(dir.cleanup);

  const loaded = await loadUserSettings(dir.dir);

  assert.deepEqual(loaded.settings, { maxLiveWorkers: 2, watchdog: { intervalMs: 10 } });
  assert.deepEqual(
    loaded.warnings.map((warning) => warning.replace(/^[^:]+: /, "")),
    ['ignoring "maxLiveWorker": unknown key', 'ignoring "watchdog.every": unknown key'],
  );
});

test("a value of the wrong type is reported and dropped", async (t) => {
  const dir = await agentDirWith(
    JSON.stringify({
      maxLiveWorkers: "8",
      workerExtensions: "all",
      shutdownTimeoutMs: -1,
      watchdog: { intervalMs: 0 },
    }),
  );
  t.after(dir.cleanup);

  const loaded = await loadUserSettings(dir.dir);

  assert.deepEqual(loaded.settings, {});
  assert.deepEqual(
    loaded.warnings.map((warning) => warning.replace(/^[^:]+: /, "")),
    [
      'ignoring "maxLiveWorkers": expected a positive integer',
      'ignoring "shutdownTimeoutMs": expected a positive integer',
      `ignoring "workerExtensions": expected "load", "none", or an array of non-empty extension paths`,
      'ignoring "watchdog.intervalMs": expected a positive integer',
    ],
  );
});

test("a workerExtensions allowlist is trimmed and home-expanded", async (t) => {
  const allowlist = await agentDirWith(
    JSON.stringify({ maxLiveWorkers: 3, workerExtensions: ["~/ext/one.js", " /opt/two.js "] }),
  );
  t.after(allowlist.cleanup);
  const empty = await agentDirWith(JSON.stringify({ workerExtensions: [] }));
  t.after(empty.cleanup);
  const none = await agentDirWith(JSON.stringify({ workerExtensions: "none" }));
  t.after(none.cleanup);

  const loaded = await loadUserSettings(allowlist.dir);
  const expected = [path.join(homedir(), "ext/one.js"), "/opt/two.js"];
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.settings, { maxLiveWorkers: 3, workerExtensions: expected });

  // Resolution keeps the normalized array as it stands, and a host keyword still wins over it.
  assert.deepEqual(resolveSettings({}, loaded.settings), {
    maxLiveWorkers: 3,
    workerExtensions: expected,
  });
  assert.deepEqual(resolveSettings({ workerExtensions: "load" }, loaded.settings), {
    maxLiveWorkers: 3,
    workerExtensions: "load",
  });

  // An empty allowlist is a value of its own: it loads no extension instead of the host's.
  const emptyLoaded = await loadUserSettings(empty.dir);
  assert.deepEqual(emptyLoaded, { settings: { workerExtensions: [] }, warnings: [] });
  assert.deepEqual(resolveSettings({}, emptyLoaded.settings), { workerExtensions: [] });

  const noneLoaded = await loadUserSettings(none.dir);
  assert.deepEqual(noneLoaded, { settings: { workerExtensions: "none" }, warnings: [] });
  assert.deepEqual(resolveSettings({}, noneLoaded.settings), { workerExtensions: "none" });
});

test("a workerExtensions array with an empty entry is dropped whole", async (t) => {
  const badEntry = await agentDirWith(
    JSON.stringify({
      maxLiveWorkers: 3,
      shutdownTimeoutMs: 1500,
      workerExtensions: ["/opt/one.js", "   "],
    }),
  );
  t.after(badEntry.cleanup);
  const notArray = await agentDirWith(JSON.stringify({ workerExtensions: {} }));
  t.after(notArray.cleanup);

  const unusable = `${USER_CONFIG_FILE}: ignoring "workerExtensions": expected "load", "none", or an array of non-empty extension paths`;
  const loaded = await loadUserSettings(badEntry.dir);
  // The bad entry costs the whole value, never just itself, and the file's other keys still apply.
  assert.deepEqual(loaded.settings, { maxLiveWorkers: 3, shutdownTimeoutMs: 1500 });
  assert.deepEqual(loaded.warnings, [unusable]);

  const rejected = await loadUserSettings(notArray.dir);
  assert.deepEqual(rejected.settings, {});
  assert.deepEqual(rejected.warnings, [unusable]);
});

test("a host's workerExtensions value is home-expanded, and an unusable one falls back", () => {
  const expected = [path.join(homedir(), "ext/host.js")];
  assert.deepEqual(resolveSettings({ workerExtensions: [" ~/ext/host.js "] }, {}), {
    workerExtensions: expected,
  });
  // An empty allowlist the host passes is a value, so the file's keyword does not win over it.
  assert.deepEqual(resolveSettings({ workerExtensions: [] }, { workerExtensions: "load" }), {
    workerExtensions: [],
  });
  // An unusable host value has no warning channel here, so only its fallback is observable.
  assert.deepEqual(
    resolveSettings({ workerExtensions: ["", "/opt/two.js"] }, { workerExtensions: "none" }),
    { workerExtensions: "none" },
  );
  assert.deepEqual(resolveSettings({ workerExtensions: [""] }, {}), {});
});

test("a bad user file is reported where the user can see it and the swarm still binds", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeFile(path.join(harness.agentDir, USER_CONFIG_FILE), "{ not json");

  const instance = await harness.start({ mode: "tui" });

  const reported = instance.uiCalls.notify.find(([message]) => message.includes("pi-swarm.json"));
  assert.ok(reported !== undefined, JSON.stringify(instance.uiCalls.notify));
  assert.equal(reported[1], "warning");
  // The session is unbound only when binding failed; a bad config file is a warning, not a failure.
  assert.ok(instance.pi.tools.has("swarm"));
  assert.equal(
    instance.uiCalls.notify.some(([, type]) => type === "error"),
    false,
  );
});
