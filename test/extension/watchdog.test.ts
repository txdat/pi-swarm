import assert from "node:assert/strict";
import test from "node:test";
import { type BoardPost, MAX_POST_CHARS } from "../../src/board/board-store.ts";
import { StallWatchdog, type WatchdogScheduler } from "../../src/extension/watchdog.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import { coordinator as boardCoordinator, createBoardFixture } from "../board/fixture.ts";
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
  text,
  mentions,
});

const TICK_INTERVAL_MS = 180_000;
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
    member("monitor", { state: "waiting" }),
    member("monitor-2", { state: "working" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  const first = await harness.watchdog.runTick();
  harness.set("monitor", { state: "working" });
  harness.set("monitor-2", { state: "waiting" });
  const second = await harness.watchdog.runTick();

  assert.deepEqual(first, { outcome: "ticked", woken: ["monitor"] });
  assert.deepEqual(second, { outcome: "ticked", woken: ["monitor-2"] });
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["monitor", "monitor-2"],
  );
  for (const [, text] of harness.woken) assertPrompt(text);
});

test("a swarm without a monitor schedules no watchdog timer and skips ticks", async () => {
  const harness = createHarness([coordinator(), member("w1", { state: "waiting" })]);
  harness.watchdog.start();

  assert.equal(harness.timers.length, 0);
  assert.equal(harness.watchdog.state(), "stopped");
  assert.deepEqual(await harness.watchdog.runTick(), { outcome: "skipped", woken: [] });
  assert.equal(harness.woken.length, 0);
});

test("resuming from dormant(no-members) wakes monitors only when a live worker exists", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "waiting" }),
    member("w1", { state: "stopped" }),
  ]);
  harness.watchdog.start();
  assert.deepEqual(await harness.watchdog.runTick(), {
    outcome: "dormant",
    reason: "no-members",
    woken: [],
  });

  // No live worker: reactivates timer without wasting a RESUME_PROMPT turn on the monitor.
  harness.watchdog.observe(post(1, "coordinator", "planning"));
  await flush();
  assert.equal(harness.watchdog.state(), "active");
  assert.equal(harness.woken.length, 0);

  // Drop back to dormant(no-members), add a live worker, then post again: monitor IS woken.
  assert.deepEqual(await harness.watchdog.runTick(), {
    outcome: "dormant",
    reason: "no-members",
    woken: [],
  });
  harness.set("w1", { state: "waiting" });
  harness.watchdog.observe(post(2, "coordinator", "@w1 go", ["w1"]));
  await flush();
  assert.equal(harness.watchdog.state(), "active");
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["monitor"],
  );
  assertPrompt(harness.woken[0][1]);
});

test("start schedules one unref'd interval and stop clears it", () => {
  const harness = createHarness([coordinator(), member("monitor", { state: "waiting" })]);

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

test("a leading coordinator [done] post without mentions makes the watchdog dormant", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  harness.watchdog.observe(post(4, "coordinator", "[done] all shipped"));

  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.watchdog.dormantReason(), "done");
  assert.deepEqual(harness.cleared, [harness.timers[0].handle]);
  assert.equal(harness.woken.length, 0);
  assert.deepEqual(await harness.watchdog.runTick(), { outcome: "skipped", woken: [] });
  assert.equal(harness.woken.length, 0);
});

test("a long coordinator [done] post moved to a note still makes the watchdog dormant", async (t) => {
  const fx = await createBoardFixture({ members: [boardCoordinator()] });
  t.after(fx.cleanup);
  const committed: BoardPost[] = [];
  const store = await fx.open({ onCommit: (entry) => committed.push(entry) });
  await store.postMessage({ member: "coordinator", text: `[done] ${"r".repeat(MAX_POST_CHARS)}` });

  const harness = createHarness([coordinator(), member("monitor", { state: "waiting" })]);
  harness.watchdog.start();
  harness.watchdog.observe(committed[0]);

  assert.match(committed[0].text, /^\[done\] read /);
  assert.equal(harness.watchdog.dormantReason(), "done");
});

test("a coordinator brief mentioning [done] or a [done] post with mentions does not trigger dormancy", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  harness.watchdog.observe(post(2, "coordinator", "@w1 reply with [done] when finished", ["w1"]));
  assert.equal(harness.watchdog.state(), "active");

  harness.watchdog.observe(post(3, "coordinator", "noted that [done] is the marker"));
  assert.equal(harness.watchdog.state(), "active");

  harness.watchdog.observe(post(4, "coordinator", "[done] @w1 handle one last check", ["w1"]));
  assert.equal(harness.watchdog.state(), "active");
});

test("a working coordinator resets the idle run just like a working worker", async () => {
  const harness = createHarness([
    coordinator({ state: "waiting" }),
    member("monitor", { state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  for (let i = 0; i < 4; i += 1) await harness.watchdog.runTick();
  harness.set("coordinator", { state: "working" });
  const whileWorking = await harness.watchdog.runTick();
  assert.equal(whileWorking.outcome, "ticked");

  harness.set("coordinator", { state: "waiting" });
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await harness.watchdog.runTick()).outcome, "ticked");
  }
  assert.deepEqual(await harness.watchdog.runTick(), {
    outcome: "dormant",
    reason: "idle",
    woken: [],
  });
});

test("a roster with no live worker makes the watchdog dormant on the next tick", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "waiting" }),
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
    member("monitor", { state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  const results = [];
  for (let index = 0; index < IDLE_TICKS; index += 1) {
    results.push(await harness.watchdog.runTick());
  }

  assert.deepEqual(results.slice(0, 4), [
    { outcome: "ticked", woken: ["monitor"] },
    { outcome: "ticked", woken: ["monitor"] },
    { outcome: "ticked", woken: ["monitor"] },
    { outcome: "ticked", woken: ["monitor"] },
  ]);
  assert.deepEqual(results[4], { outcome: "dormant", reason: "idle", woken: [] });
  assert.equal(harness.woken.length, 4);
  assert.deepEqual(harness.cleared, [harness.timers[0].handle]);
  assert.equal(harness.watchdog.dormantReason(), "idle");
});

test("a working worker resets the idle run", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "waiting" }),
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
    member("monitor", { state: "waiting" }),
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
    ["monitor"],
  );
  assertPrompt(harness.woken[0][1]);
  assert.deepEqual(await harness.watchdog.runTick(), { outcome: "ticked", woken: ["monitor"] });
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["monitor", "monitor"],
  );
  assertPrompt(harness.woken[1][1]);
});

test("@monitor resume resumes a dormant watchdog while a repeated [done] does not", async () => {
  const harness = createHarness([coordinator(), member("monitor", { state: "waiting" })]);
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
    ["monitor"],
  );
  assertPrompt(harness.woken[0][1]);
});

test("a watchdog restored on a [done] post opens dormant and starts only after a new post", async () => {
  const harness = createHarness(
    [coordinator(), member("monitor", { state: "waiting" })],
    post(4, "coordinator", "[done] all shipped"),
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
    ["monitor"],
  );
  assertPrompt(harness.woken[0][1]);
});

test("monitor posts while dormant do not resume the watchdog", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "waiting" }),
    member("monitor-1", { state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();
  harness.watchdog.observe(post(4, "coordinator", "[done]"));
  assert.equal(harness.watchdog.state(), "dormant");

  harness.watchdog.observe(post(5, "monitor", "noted, shutting down"));
  harness.watchdog.observe(post(6, "monitor-1", "also standing down"));
  await flush();

  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.timers.length, 1);
  assert.equal(harness.woken.length, 0);

  harness.watchdog.observe(post(7, "w1", "follow-up needed"));
  await flush();
  assert.equal(harness.watchdog.state(), "active");
  assert.equal(harness.timers.length, 2);
  assert.deepEqual(
    harness.woken.map(([name]) => name),
    ["monitor", "monitor-1"],
  );
});

test("a working monitor's own turn does not reset the idle count forever", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "working" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  for (let i = 0; i < 4; i += 1) {
    const result = await harness.watchdog.runTick();
    assert.deepEqual(result, { outcome: "ticked", woken: [] });
  }
  assert.deepEqual(await harness.watchdog.runTick(), {
    outcome: "dormant",
    reason: "idle",
    woken: [],
  });
  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.woken.length, 0);
});

test("a monitor alternating waiting and working across ticks still goes idle-dormant (F87)", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  harness.watchdog.start();

  for (let i = 0; i < 4; i += 1) {
    const result = await harness.watchdog.runTick();
    assert.equal(result.outcome, "ticked");
    harness.set("monitor", { state: i % 2 === 0 ? "working" : "waiting" });
  }
  assert.deepEqual(await harness.watchdog.runTick(), {
    outcome: "dormant",
    reason: "idle",
    woken: [],
  });
  assert.equal(harness.watchdog.state(), "dormant");
  assert.equal(harness.watchdog.dormantReason(), "idle");
});

test("waking monitors aborts remaining monitors if the watchdog becomes dormant mid-loop", async () => {
  let resolveFirstWake: (taken: boolean) => void = () => undefined;
  const firstWake = new Promise<boolean>((resolve) => {
    resolveFirstWake = resolve;
  });
  let calls = 0;
  const members = [
    coordinator(),
    member("monitor-1", { state: "waiting" }),
    member("monitor-2", { state: "waiting" }),
    member("w1", { state: "working" }),
  ];
  const woken: Array<[string, string]> = [];
  const { scheduler } = fakeScheduler();
  const watchdog = new StallWatchdog({
    members: () => members,
    wake: async (name: string, text: string) => {
      calls += 1;
      woken.push([name, text]);
      if (name === "monitor-1") return firstWake;
      return true;
    },
    scheduler,
  });
  watchdog.start();

  const ticking = watchdog.runTick();
  await flush();
  assert.equal(calls, 1);

  watchdog.observe(post(10, "coordinator", "[done]"));
  assert.equal(watchdog.state(), "dormant");

  resolveFirstWake(true);
  const result = await ticking;
  assert.equal(calls, 1);
  assert.deepEqual(
    woken.map(([name]) => name),
    ["monitor-1"],
  );
  assert.deepEqual(result, { outcome: "ticked", woken: ["monitor-1"] });
});

test("runTick also targets stopped monitors so the runtime can revive them", async () => {
  const harness = createHarness([
    coordinator(),
    member("monitor", { state: "stopped" }),
    member("w1", { state: "working" }),
  ]);
  harness.watchdog.start();

  const result = await harness.watchdog.runTick();
  assert.deepEqual(result, { outcome: "ticked", woken: ["monitor"] });
  assert.equal(harness.woken.length, 1);
  assert.equal(harness.woken[0][0], "monitor");
  assertPrompt(harness.woken[0][1]);
});
