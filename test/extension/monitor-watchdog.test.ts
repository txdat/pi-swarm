import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { WatchdogScheduler } from "../../src/extension/watchdog.ts";
import { waitFor } from "../runtime/spawn-fixture.ts";
import { createExtensionHarness, type ExtensionInstance, parseStatus } from "./fixture.ts";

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

const rosterState = async (
  instance: ExtensionInstance,
  name: string,
): Promise<string | undefined> =>
  parseStatus(await instance.call("swarm", { action: "status" })).members.find(
    (row) => row.name === name,
  )?.state;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

test("session shutdown clears the watchdog interval and no later tick prompts the monitor", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("watching")]);
  const { scheduler, timers, cleared } = fakeScheduler();
  const instance = await harness.start({ watchdog: { scheduler } });

  await instance.call("swarm", {
    action: "add",
    name: "monitor",
    brief: "watch the swarm",
    model: harness.modelRef,
  });
  await harness.sessionFor("monitor").waitForIdle();
  await waitFor(
    () => rosterState(instance, "monitor"),
    (state) => state === "waiting",
    "the monitor to park",
  );

  assert.equal(timers.length, 1);
  const prompts = harness.prompts.get("monitor") ?? [];
  assert.deepEqual(
    prompts.map((entry) => entry.text),
    [
      `You are "monitor" (spawner: coordinator, workspace: inherit ${harness.repo}).\n#1 coordinator: watch the swarm`,
    ],
  );

  await instance.emit("session_shutdown", { reason: "quit" });
  assert.deepEqual(cleared, [timers[0].handle]);

  timers[0].callback();
  await delay(50);
  assert.equal(prompts.length, 1);
});

test("the bundled monitor skill states the contract and ships", async () => {
  const skill = await readFile(
    new URL("../../skills/swarm-monitor/SKILL.md", import.meta.url),
    "utf8",
  );
  const manifest = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { pi: { skills: string[] } };

  assert.match(skill, /^---\nname: swarm-monitor\n/m);
  assert.match(skill, /^description: /m);
  for (const expected of [
    "[tick]",
    "swarm_wait",
    "mentions_only: false",
    "#seq",
    "three alerts",
    "Never do a worker's task",
  ]) {
    assert.ok(skill.includes(expected), `the monitor skill must mention ${expected}`);
  }
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
});
