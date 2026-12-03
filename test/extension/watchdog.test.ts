import assert from "node:assert/strict";
import test from "node:test";
import type { BoardPost } from "../../src/board/board-store.ts";
import { StallWatchdog, type WatchdogScheduler } from "../../src/extension/watchdog.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import { coordinator, member } from "../runtime/fixture.ts";

interface FakeHandle {
  unrefCalls: number;
  unref: () => void;
}

interface FakeTimer {
  callback: () => void;
  ms: number;
  handle: FakeHandle;
}

interface FakeScheduler {
  scheduler: WatchdogScheduler;
  timers: FakeTimer[];
  cleared: unknown[];
}

const fakeScheduler = (): FakeScheduler => {
  const timers: FakeTimer[] = [];
  const cleared: unknown[] = [];
  const scheduler: WatchdogScheduler = {
    setInterval: (callback, ms) => {
      const handle: FakeHandle = { unrefCalls: 0, unref: () => undefined };
      handle.unref = () => {
        handle.unrefCalls += 1;
      };
      timers.push({ callback, ms, handle });
      return handle;
    },
    clearInterval: (handle) => {
      cleared.push(handle);
    },
  };
  return { scheduler, timers, cleared };
};

interface WatchdogHarness extends FakeScheduler {
  watchdog: StallWatchdog;
  woken: [string, string][];
  roster: RosterMember[];
  set(name: string, patch: Partial<RosterMember>): void;
}

const createHarness = (roster: RosterMember[], restored?: BoardPost): WatchdogHarness => {
  const { scheduler, timers, cleared } = fakeScheduler();
  const woken: [string, string][] = [];
  let members = [...roster];
  const watchdog = new StallWatchdog({
    members: () => members,
    wake: async (name, text) => {
      woken.push([name, text]);
      return true;
    },
    ...(restored === undefined ? {} : { restored }),
    scheduler,
  });
  const set = (name: string, patch: Partial<RosterMember>): void => {
    members = members.map((entry) => (entry.name === name ? { ...entry, ...patch } : entry));
  };
  return {
    watchdog,
    woken,
    scheduler,
    timers,
    cleared,
    get roster() {
      return members;
    },
    set,
  };
};

const post = (seq: number, from: string, text: string, mentions: string[] = []): BoardPost => ({
  seq,
  ts: "2025-01-01T00:00:00.000Z",
  member: from,
  channel: "main",
  text,
  mentions,
});

const TICK_INTERVAL_MS = 60_000;
const IDLE_TICKS = 5;

/** The prompt contract a monitor relies on: a `[tick]` marker and the park call it names. */
const assertPrompt = (text: string): void => {
  assert.ok(text.startsWith("[tick]"), `${text} must start with [tick]`);
  assert.match(text, /swarm_wait/);
  assert.match(text, /mentions_only: false/);
};

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

test("a tick wakes each waiting monitor and no one else", async () => {
  const harness = createHarness([
    coordinator(),
    member("mon", { role: "monitor", state: "waiting" }),
    member("w2", { role: "monitor", state: "working" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  const first = await harness.watchdog.runTick();
  harness.set("mon", { state: "working" });
  harness.set("w2", { state: "waiting" });
  const second = await harness.watchdog.runTick();

  assert.deepEqual(first, { outcome: "ticked", woken: ["mon"] });
  assert.deepEqual(second, { outcome: "ticked", woken: ["w2"] });
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["mon", "w2"],
  );
  for (const [, text] of harness.woken) assertPrompt(text);
});

test("a swarm without a monitor ticks with an empty wake list", async () => {
  const harness = createHarness([coordinator(), member("w1", { state: "waiting" })]);
  harness.watchdog.start();

  const result = await harness.watchdog.runTick();

  assert.deepEqual(result, { outcome: "ticked", woken: [] });
  assert.equal(harness.woken.length, 0);
});

test("start schedules one unref'd interval and stop clears it", () => {
  const harness = createHarness([coordinator()]);

  harness.watchdog.start();
  harness.watchdog.start();
  harness.watchdog.stop();
  harness.watchdog.stop();

  assert.equal(harness.timers.length, 1);
  assert.equal(harness.timers[0].ms, TICK_INTERVAL_MS);
  assert.equal(typeof harness.timers[0].callback, "function");
  assert.equal(harness.timers[0].handle.unrefCalls, 1);
  assert.deepEqual(harness.cleared, [harness.timers[0].handle]);
  assert.equal(harness.watchdog.state(), "stopped");
});

test("a coordinator [done] post makes the watchdog dormant without ticking", async () => {
  const harness = createHarness([
    coordinator(),
    member("mon", { role: "monitor", state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  harness.watchdog.observe(post(4, "coordinator", "all shipped — [done]"));

  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.watchdog.dormantReason(), "done");
  assert.deepEqual(harness.cleared, [harness.timers[0].handle]);
  assert.equal(harness.woken.length, 0);
  assert.deepEqual(await harness.watchdog.runTick(), { outcome: "skipped", woken: [] });
  assert.equal(harness.woken.length, 0);
});

test("a roster with no live worker makes the watchdog dormant on the next tick", async () => {
  const harness = createHarness([
    coordinator(),
    member("mon", { role: "monitor", state: "waiting" }),
    member("w1", { state: "stopped" }),
  ]);
  harness.watchdog.start();

  const result = await harness.watchdog.runTick();

  assert.deepEqual(result, { outcome: "dormant", reason: "no-members", woken: [] });
  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.watchdog.dormantReason(), "no-members");
  assert.equal(harness.woken.length, 0);
  assert.deepEqual(harness.cleared, [harness.timers[0].handle]);
});

test("the fifth unchanged idle tick makes the watchdog dormant", async () => {
  const harness = createHarness([
    coordinator(),
    member("mon", { role: "monitor", state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  const results = [];
  for (let index = 0; index < IDLE_TICKS; index += 1) {
    results.push(await harness.watchdog.runTick());
  }

  assert.deepEqual(results.slice(0, 4), [
    { outcome: "ticked", woken: ["mon"] },
    { outcome: "ticked", woken: ["mon"] },
    { outcome: "ticked", woken: ["mon"] },
    { outcome: "ticked", woken: ["mon"] },
  ]);
  assert.deepEqual(results[4], { outcome: "dormant", reason: "idle", woken: [] });
  assert.equal(harness.woken.length, 4);
  assert.deepEqual(harness.cleared, [harness.timers[0].handle]);
  assert.equal(harness.watchdog.dormantReason(), "idle");
});

test("a working worker resets the idle run", async () => {
  const harness = createHarness([
    coordinator(),
    member("mon", { role: "monitor", state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  const results = [];
  for (let index = 0; index < 4; index += 1) results.push(await harness.watchdog.runTick());
  harness.set("w1", { state: "working" });
  results.push(await harness.watchdog.runTick());
  harness.set("w1", { state: "waiting" });
  for (let index = 0; index < 4; index += 1) results.push(await harness.watchdog.runTick());
  results.push(await harness.watchdog.runTick());

  assert.deepEqual(
    results.map((result) => result.outcome),
    [
      "ticked",
      "ticked",
      "ticked",
      "ticked",
      "ticked",
      "ticked",
      "ticked",
      "ticked",
      "ticked",
      "dormant",
    ],
  );
  assert.deepEqual(results[9], { outcome: "dormant", reason: "idle", woken: [] });
  assert.equal(harness.woken.length, 9);
});

test("a new board post resumes a dormant watchdog and restarts its interval", async () => {
  const harness = createHarness([
    coordinator(),
    member("mon", { role: "monitor", state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();
  harness.watchdog.observe(post(4, "coordinator", "[done]"));
  assert.equal(harness.watchdog.state(), "dormant");

  harness.watchdog.observe(post(5, "w1", "back to work"));
  await flush();

  assert.equal(harness.watchdog.state(), "active");
  assert.equal(harness.timers.length, 2);
  assert.equal(harness.timers[1].ms, TICK_INTERVAL_MS);
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["mon"],
  );
  assertPrompt(harness.woken[0][1]);
  assert.deepEqual(await harness.watchdog.runTick(), { outcome: "ticked", woken: ["mon"] });
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["mon", "mon"],
  );
  assertPrompt(harness.woken[1][1]);
});

test("@monitor resume resumes a dormant watchdog while a repeated [done] does not", async () => {
  const harness = createHarness([
    coordinator(),
    member("mon", { role: "monitor", state: "waiting" }),
  ]);
  harness.watchdog.start();
  harness.watchdog.observe(post(4, "coordinator", "[done]"));
  assert.deepEqual(harness.cleared, [harness.timers[0].handle]);

  harness.watchdog.observe(post(5, "coordinator", "[done] still done"));
  await flush();
  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.timers.length, 1);
  assert.equal(harness.woken.length, 0);

  harness.watchdog.observe(post(6, "w1", "@monitor resume", ["monitor"]));
  await flush();
  assert.equal(harness.watchdog.state(), "active");
  assert.equal(harness.timers.length, 2);
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["mon"],
  );
  assertPrompt(harness.woken[0][1]);
});

test("a watchdog restored on a [done] post opens dormant and starts only after a new post", async () => {
  const harness = createHarness(
    [coordinator(), member("mon", { role: "monitor", state: "waiting" })],
    post(4, "coordinator", "all shipped — [done]"),
  );

  // The extension starts the watchdog on every active reload, so the restored dormancy has to hold
  // through `start()`: a reload is not a post, and nothing restarts the timer for it.
  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.watchdog.dormantReason(), "done");
  harness.watchdog.start();
  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.timers.length, 0);
  assert.deepEqual(await harness.watchdog.runTick(), { outcome: "skipped", woken: [] });
  assert.equal(harness.woken.length, 0);

  harness.watchdog.observe(post(5, "w1", "one more thing"));
  await flush();

  assert.equal(harness.watchdog.state(), "active");
  assert.equal(harness.timers.length, 1);
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["mon"],
  );
  assertPrompt(harness.woken[0][1]);
});
