import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { WatchdogScheduler } from "../../src/extension/watchdog.ts";
import { boardLine, coordinator, createExtensionHarness, member, writeRoster } from "./fixture.ts";

const fakeScheduler = (): {
  scheduler: WatchdogScheduler;
  timers: { callback: () => void; ms: number; handle: unknown }[];
  cleared: unknown[];
} => {
  const timers: { callback: () => void; ms: number; handle: unknown }[] = [];
  const cleared: unknown[] = [];
  return {
    timers,
    cleared,
    scheduler: {
      setInterval: (callback, ms) => {
        const handle = { id: timers.length + 1 };
        timers.push({ callback, ms, handle });
        return handle;
      },
      clearInterval: (handle) => {
        cleared.push(handle);
      },
    },
  };
};

const boardFile = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

/** A stopped swarm's state on disk: the members a reload restores and the posts it replays. */
const restoreSwarm = async (
  harness: Awaited<ReturnType<typeof createExtensionHarness>>,
  lines: readonly string[],
): Promise<void> => {
  await writeRoster(harness.swarmDir, "shipped", [
    coordinator({ model: harness.modelRef, parkedOn: 2 }),
    member("monitor", { state: "waiting" }),
    member("w1", { state: "waiting" }),
  ]);
  await writeFile(path.join(harness.swarmDir, "board.jsonl"), boardFile(lines));
};

test("a reloaded [done] swarm schedules no watchdog interval until a new post arrives", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await restoreSwarm(harness, [
    boardLine({ seq: 1, member: "coordinator", channel: "main", text: "@w1 finish up" }),
    boardLine({ seq: 2, member: "coordinator", channel: "main", text: "[done] shipped" }),
  ]);

  const { scheduler, timers } = fakeScheduler();
  const instance = await harness.start({ watchdog: { scheduler } });

  // The swarm ended before the reload, and a reload is not a board post: the timer stays cleared
  // until a post after the `[done]` one arrives.
  assert.equal(timers.length, 0);

  await instance.call("post_message", { text: "@w1 one more thing" });
  assert.equal(timers.length, 1);
});

test("a restored swarm whose coordinator brief mentions [done] starts active", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await restoreSwarm(harness, [
    boardLine({
      seq: 1,
      member: "coordinator",
      text: "@w1 implement feature and report [done]",
      mentions: ["w1"],
    }),
  ]);

  const { scheduler, timers } = fakeScheduler();
  await harness.start({ watchdog: { scheduler } });

  assert.equal(timers.length, 1);
});

test("a reloaded swarm whose last post is not [done] starts the watchdog", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await restoreSwarm(harness, [
    boardLine({ seq: 1, member: "coordinator", channel: "main", text: "@w1 finish up" }),
    boardLine({ seq: 2, member: "w1", channel: "main", text: "still working" }),
  ]);

  const { scheduler, timers } = fakeScheduler();
  await harness.start({ watchdog: { scheduler } });

  assert.equal(timers.length, 1);
});
