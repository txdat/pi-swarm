import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { exists } from "../../src/workspace/workspace-manager.ts";
import { addWorker, awaitRow, createSpawnHarness, idle, waitFor } from "./spawn-fixture.ts";

test("killing a worker closes its session before removing its workspace", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const workspacePath = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(workspacePath !== undefined);
  let disposes = 0;
  let existedAtDispose: boolean | undefined;
  const originalDispose = session.dispose.bind(session);
  session.dispose = () => {
    disposes += 1;
    existedAtDispose = existsSync(workspacePath);
    originalDispose();
  };

  await harness.actions.kill("coordinator", "w1");

  assert.equal(disposes, 1);
  assert.equal(existedAtDispose, true);
  assert.equal(await exists(workspacePath), false);
  const killedRow = harness.roster.get("w1");
  assert.equal(killedRow?.status, "killed");
  assert.equal(killedRow?.workspaceRecord?.cleanupPending, false);
});

test("shutdown stays bounded and disposes the session once when abort never settles", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  let disposes = 0;
  session.abort = () => new Promise<void>(() => undefined);
  const originalDispose = session.dispose.bind(session);
  session.dispose = () => {
    disposes += 1;
    originalDispose();
  };

  const startedAt = performance.now();
  await harness.runtime.shutdown(200);
  const elapsed = performance.now() - startedAt;

  assert.ok(elapsed >= 150, `shutdown took ${elapsed} ms`);
  assert.ok(elapsed < 2000, `shutdown took ${elapsed} ms`);
  assert.equal(disposes, 1);
  const persisted = JSON.parse(
    await readFile(path.join(harness.swarmDir, "roster.json"), "utf8"),
  ) as { members: { name: string; status: string }[] };
  assert.equal(persisted.members.find((member) => member.name === "w1")?.status, "stopped");
});

test("hibernating a done worker disposes its session once and a mention revives it from the same file", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] ok" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const firstSession = harness.sessions.get("w1");
  assert.ok(firstSession !== undefined);
  const sessionFile = harness.roster.get("w1")?.sessionFile;
  assert.ok(typeof sessionFile === "string");
  let disposes = 0;
  const originalDispose = firstSession.dispose.bind(firstSession);
  firstSession.dispose = () => {
    disposes += 1;
    originalDispose();
  };
  harness.respond([fauxAssistantMessage("back again")]);

  assert.equal(await harness.runtime.reclaimSlots(1), 1);
  assert.equal(harness.roster.get("w1")?.state, "stopped");
  assert.equal(disposes, 1);

  await harness.runtime.post("coordinator", "@w1 again");
  const revived = await waitFor(
    () => harness.sessions.get("w1"),
    (session) => session !== undefined && session !== firstSession,
    "the revived session",
  );
  assert.ok(revived !== undefined);
  await waitFor(
    () => harness.prompts.get("w1") ?? [],
    (prompts) => prompts.some((entry) => entry.text.includes("again")),
    "the revived turn's prompt",
  );
  await idle(harness, "w1");
  assert.equal(revived.sessionFile, sessionFile);
});

test("switching a waiting worker with a thinking suffix applies the model and level before its next prompt", async (t) => {
  const harness = await createSpawnHarness({
    models: [{ id: "faux-1" }, { id: "faux-2", reasoning: true }],
  });
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const recorded: { model: string | undefined; thinkingLevel: string }[] = [];
  const originalPrompt = session.prompt.bind(session);
  session.prompt = (text: string, promptOptions?: Parameters<AgentSession["prompt"]>[1]) => {
    recorded.push({ model: session.model?.id, thinkingLevel: session.thinkingLevel });
    return originalPrompt(text, promptOptions);
  };
  harness.respond([fauxAssistantMessage("resumed")]);

  await harness.actions.model("coordinator", { name: "w1", model: "faux-2:high" });
  await idle(harness, "w1");

  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0], { model: "faux-2", thinkingLevel: "high" });
});

test("concurrent kills serialize so a second kill waits for the first session close", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const workspacePath = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(workspacePath !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  let disposes = 0;
  session.dispose = () => {
    disposes += 1;
    startedDispose();
    return disposeGate;
  };

  const first = harness.actions.kill("coordinator", "w1");
  await disposeStarted;
  const second = harness.actions.kill("coordinator", "w1");
  const secondRejected = assert.rejects(second, /already killed/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(existsSync(workspacePath), true);
  assert.equal(harness.roster.get("w1")?.status, "active");
  releaseDispose();
  await first;
  await secondRejected;
  assert.equal(disposes, 1);
  assert.equal(await exists(workspacePath), false);
  const killed = harness.roster.get("w1");
  assert.equal(killed?.status, "killed");
  assert.equal(killed?.workspaceRecord?.cleanupPending, false);
});

test("a spawn being killed waits for the in-flight close before removing its workspace", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const spawn = harness.runtime.spawn({
    caller: "coordinator",
    name: "w1",
    brief: "work",
    model: harness.models[0],
    workspace: "share",
    briefOrder: { turn, release: () => undefined },
  });
  const spawnFailed = assert.rejects(spawn, /was killed while starting/);
  await waitFor(
    () => harness.runtime.isLive("w1"),
    (live) => live,
    "the spawn's live worker",
  );
  const workspacePath = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(workspacePath !== undefined);
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  let disposes = 0;
  session.dispose = () => {
    disposes += 1;
    startedDispose();
    return disposeGate;
  };

  const kill = harness.actions.kill("coordinator", "w1");
  await disposeStarted;
  releaseTurn();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(existsSync(workspacePath), true);
  releaseDispose();
  await kill;
  await spawnFailed;
  assert.equal(disposes, 1);
  assert.equal(await exists(workspacePath), false);
});

test("pending workspace cleanup skips a member whose hibernating session is still closing", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] ok" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  harness.respond([fauxAssistantMessage("other")]);
  await addWorker(harness, { name: "w2", brief: "work" });
  await idle(harness, "w2");
  await awaitRow(harness, "w2", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const workspacePath = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(workspacePath !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  session.dispose = () => {
    startedDispose();
    return disposeGate;
  };

  const reclaim = harness.runtime.reclaimSlots(1);
  await disposeStarted;
  await awaitRow(harness, "w1", (member) => member.state === "stopped");
  const killW1 = harness.actions.kill("coordinator", "w1");
  await waitFor(
    () => harness.roster.get("w1")?.status,
    (status) => status === "killed",
    'roster status "killed" for "w1"',
  );
  await harness.actions.kill("coordinator", "w2");
  assert.equal(existsSync(workspacePath), true);
  releaseDispose();
  assert.equal(await reclaim, 1);
  await killW1;
  assert.equal(await exists(workspacePath), false);
  assert.equal(harness.roster.get("w1")?.workspaceRecord?.cleanupPending, false);
});

test("a hibernating helper stays a workspace dependent while its session closes", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("parent")]);
  await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] helper" })]),
    fauxAssistantMessage("settled"),
    fauxAssistantMessage("parent acknowledged"),
    fauxAssistantMessage("extra"),
  ]);
  await harness.runtime.spawn({
    caller: "w1",
    name: "h1",
    brief: "help",
    model: harness.models[0],
    workspace: "inherit",
  });
  await awaitRow(harness, "h1", (member) => member.state === "waiting");

  const parentPath = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(parentPath !== undefined);
  const session = harness.sessions.get("h1");
  assert.ok(session !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  session.dispose = () => {
    startedDispose();
    return disposeGate;
  };

  const reclaim = harness.runtime.reclaimSlots(1);
  await disposeStarted;
  await awaitRow(harness, "h1", (member) => member.state === "stopped");
  const killHelper = harness.actions.kill("coordinator", "h1");
  await waitFor(
    () => harness.roster.get("h1")?.status,
    (status) => status === "killed",
    'roster status "killed" for "h1"',
  );
  const killed = await harness.actions.kill("coordinator", "w1");
  assert.equal(killed.killed[0]?.workspace.status, "cleanup_pending");
  assert.equal(existsSync(parentPath), true);
  releaseDispose();
  await reclaim;
  await killHelper;
  assert.equal(await exists(parentPath), false);
});

test("kill cleans up when a session close throws or rejects", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("one")]);
  await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  harness.respond([fauxAssistantMessage("two")]);
  await addWorker(harness, { name: "w2", brief: "work", workspace: "share" });
  await idle(harness, "w2");
  await awaitRow(harness, "w2", (member) => member.state === "waiting");

  const paths = {
    w1: harness.roster.get("w1")?.workspaceRecord?.path,
    w2: harness.roster.get("w2")?.workspaceRecord?.path,
  };
  assert.ok(paths.w1 !== undefined && paths.w2 !== undefined);
  const first = harness.sessions.get("w1");
  const second = harness.sessions.get("w2");
  assert.ok(first !== undefined && second !== undefined);
  first.dispose = () => {
    throw new Error("sync close failure");
  };
  second.dispose = () => Promise.reject(new Error("async close failure"));

  await harness.actions.kill("coordinator", "w1");
  await harness.actions.kill("coordinator", "w2");
  assert.equal(await exists(paths.w1), false);
  assert.equal(await exists(paths.w2), false);
  assert.equal(harness.roster.get("w1")?.status, "killed");
  assert.equal(harness.roster.get("w2")?.status, "killed");
});

test("a spawn rollback survives a rejecting dispose and surfaces the spawn error", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  const originalPost = harness.board.postMessage.bind(harness.board);
  let workspacePath: string | undefined;
  let stubbed = false;
  harness.board.postMessage = (input) => {
    if (!stubbed && input.text.includes("@w1")) {
      stubbed = true;
      workspacePath = harness.roster.get("w1")?.workspaceRecord?.path;
      const session = harness.sessions.get("w1");
      assert.ok(session !== undefined);
      session.dispose = () => Promise.reject(new Error("dispose boom"));
      return Promise.reject(new Error("board write failed"));
    }
    return originalPost(input);
  };

  await assert.rejects(
    addWorker(harness, { name: "w1", brief: "work", workspace: "share" }),
    /board write failed/,
  );
  assert.ok(workspacePath !== undefined);
  assert.equal(await exists(workspacePath), false);
  assert.equal(harness.roster.get("w1"), undefined);
});

test("hibernation completes when dispose rejects and a concurrent mention still revives", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] ok" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const first = harness.sessions.get("w1");
  assert.ok(first !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let rejectDispose!: (error: Error) => void;
  const disposeGate = new Promise<void>((_resolve, reject) => {
    rejectDispose = reject;
  });
  first.dispose = () => {
    startedDispose();
    return disposeGate;
  };
  harness.respond([fauxAssistantMessage("back again")]);

  const reclaim = harness.runtime.reclaimSlots(1);
  await disposeStarted;
  const mention = harness.runtime.post("coordinator", "@w1 again");
  rejectDispose(new Error("close failed"));
  assert.equal(await reclaim, 1);
  await mention;
  await waitFor(
    () => harness.prompts.get("w1") ?? [],
    (prompts) => prompts.some((entry) => entry.text.includes("again")),
    "the revived turn's prompt",
  );
  const revived = await waitFor(
    () => harness.sessions.get("w1"),
    (session) => session !== undefined && session !== first,
    "the revived session",
  );
  assert.ok(revived !== undefined);
});

test("a mention queued during a failing hibernation wakes the worker after it settles", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] ok" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const first = harness.sessions.get("w1");
  assert.ok(first !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  first.dispose = () => {
    startedDispose();
    return disposeGate;
  };
  harness.respond([fauxAssistantMessage("after failure")]);

  const originalParkState = harness.board.parkState.bind(harness.board);
  const originalIsParked = harness.board.isParked.bind(harness.board);
  const originalPark = harness.board.park.bind(harness.board);
  let failParkOnce = true;
  harness.board.parkState = () => undefined;
  harness.board.isParked = () => false;
  harness.board.park = (member, since, mentionsOnly, from) => {
    if (failParkOnce && member === "w1") {
      failParkOnce = false;
      throw new Error("park failed");
    }
    originalPark(member, since, mentionsOnly, from);
  };
  const reclaim = harness.runtime.reclaimSlots(1);
  const reclaimFailed = assert.rejects(reclaim, /park failed/);
  await disposeStarted;
  const mention = harness.runtime.post("coordinator", "@w1 again");
  releaseDispose();
  await reclaimFailed;
  harness.board.parkState = originalParkState;
  harness.board.isParked = originalIsParked;
  harness.board.park = originalPark;
  await mention;
  await waitFor(
    () => harness.prompts.get("w1") ?? [],
    (prompts) => prompts.some((entry) => entry.text.includes("again")),
    "the revived turn's prompt",
  );
});

test("a concurrent kill during revival does not dispose the revived session twice", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] ok" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const first = harness.sessions.get("w1");
  assert.ok(first !== undefined);
  assert.equal(await harness.runtime.reclaimSlots(1), 1);

  const originalUpdate = harness.roster.update.bind(harness.roster);
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  let activeReached!: () => void;
  const reached = new Promise<void>((resolve) => {
    activeReached = resolve;
  });
  let paused = false;
  harness.roster.update = async (name, patch) => {
    if (!paused && name === "w1" && patch.status === "active") {
      paused = true;
      activeReached();
      await activeGate;
    }
    return originalUpdate(name, patch);
  };
  harness.respond([fauxAssistantMessage("revived")]);

  const mention = harness.runtime.post("coordinator", "@w1 wake");
  await reached;
  const revived = await waitFor(
    () => harness.sessions.get("w1"),
    (session) => session !== undefined && session !== first,
    "the revived session",
  );
  assert.ok(revived !== undefined);
  let revivedDisposes = 0;
  const originalRevivedDispose = revived.dispose.bind(revived);
  revived.dispose = () => {
    revivedDisposes += 1;
    return originalRevivedDispose();
  };
  const kill = harness.actions.kill("coordinator", "w1");
  await waitFor(
    () => revivedDisposes,
    (count) => count >= 1,
    "the concurrent kill's close",
  );
  releaseActive();
  await kill;
  await mention;
  await new Promise((resolve) => setTimeout(resolve, 20));
  harness.roster.update = originalUpdate;
  assert.equal(revivedDisposes, 1);
});

test("shutdown clears its deadline timer when abort throws synchronously", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  session.abort = () => {
    throw new Error("sync abort failure");
  };

  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const rawSetTimeout = originalSetTimeout as (
    handler: unknown,
    delay?: number,
    ...args: unknown[]
  ) => ReturnType<typeof setTimeout>;
  const rawClearTimeout = originalClearTimeout as (handle?: ReturnType<typeof setTimeout>) => void;
  let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  globalThis.setTimeout = ((handler: unknown, delay?: number, ...args: unknown[]) => {
    const handle = rawSetTimeout(handler, delay, ...args);
    if (delay === 12345) shutdownTimer = handle;
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle !== undefined && handle === shutdownTimer) cleared = true;
    rawClearTimeout(handle);
  }) as typeof clearTimeout;
  try {
    await harness.runtime.shutdown(12345);
    assert.ok(shutdownTimer !== undefined);
    assert.equal(cleared, true);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    if (shutdownTimer !== undefined && !cleared) rawClearTimeout(shutdownTimer);
  }
});

test("shutdown passes the remaining deadline as graceMs to dispose", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");
  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  let seen: number | undefined;
  const originalDispose = session.dispose.bind(session);
  session.dispose = (graceMs?: number) => {
    seen = graceMs;
    return originalDispose();
  };

  await harness.runtime.shutdown(500);
  assert.equal(typeof seen, "number");
  assert.ok(seen !== undefined && seen > 0 && seen <= 500);
});

test("runtime dispose closes remaining workers when one close throws or rejects", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);
  for (const name of ["w1", "w2", "w3"]) {
    harness.respond([fauxAssistantMessage(`done ${name}`)]);
    await addWorker(harness, { name, brief: "work" });
    await idle(harness, name);
    await awaitRow(harness, name, (member) => member.state === "waiting");
  }
  const first = harness.sessions.get("w1");
  const second = harness.sessions.get("w2");
  const third = harness.sessions.get("w3");
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  first.dispose = () => {
    throw new Error("sync close failure");
  };
  second.dispose = () => Promise.reject(new Error("async close failure"));
  let thirdDisposes = 0;
  const originalThirdDispose = third.dispose.bind(third);
  third.dispose = () => {
    thirdDisposes += 1;
    return originalThirdDispose();
  };

  await harness.runtime.dispose();
  assert.equal(thirdDisposes, 1);
});

test("hibernation waits for a close that started while its stop write was pending", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "[done] ok" })]),
    fauxAssistantMessage("settled"),
  ]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  session.dispose = () => {
    startedDispose();
    return disposeGate;
  };

  const originalUpdate = harness.roster.update.bind(harness.roster);
  let pausedResolve!: () => void;
  const stopPaused = new Promise<void>((resolve) => {
    pausedResolve = resolve;
  });
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  let held = false;
  harness.roster.update = (name, patch) => {
    if (!held && name === "w1" && patch.status === "stopped") {
      held = true;
      pausedResolve();
      return stopGate.then(() => originalUpdate(name, patch));
    }
    return originalUpdate(name, patch);
  };

  const reclaim = harness.runtime.reclaimSlots(1);
  await stopPaused;
  const disposing = harness.runtime.dispose();
  await disposeStarted;
  releaseStop();

  let reclaimSettled = false;
  void reclaim.then(() => {
    reclaimSettled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reclaimSettled, false);

  releaseDispose();
  assert.equal(await reclaim, 1);
  await disposing;
});

test("kill is rejected while the swarm is shutting down", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  await harness.runtime.shutdown(500);
  await assert.rejects(harness.actions.kill("coordinator", "w1"), /shutting down/);
});

test("kill waits for a close already in flight after the live worker was removed", async (t) => {
  const harness = await createSpawnHarness();
  t.after(harness.cleanup);

  harness.respond([fauxAssistantMessage("work done")]);
  await addWorker(harness, { name: "w1", brief: "work", workspace: "share" });
  await idle(harness, "w1");
  await awaitRow(harness, "w1", (member) => member.state === "waiting");

  const session = harness.sessions.get("w1");
  assert.ok(session !== undefined);
  const workspacePath = harness.roster.get("w1")?.workspaceRecord?.path;
  assert.ok(workspacePath !== undefined);
  let startedDispose!: () => void;
  const disposeStarted = new Promise<void>((resolve) => {
    startedDispose = resolve;
  });
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  session.dispose = () => {
    startedDispose();
    return disposeGate;
  };

  const disposing = harness.runtime.dispose();
  await disposeStarted;
  const kill = harness.actions.kill("coordinator", "w1");
  let killSettled = false;
  void kill.then(
    () => {
      killSettled = true;
    },
    () => {
      killSettled = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(killSettled, false);
  assert.equal(existsSync(workspacePath), true);

  releaseDispose();
  await disposing;
  const killed = await kill;
  assert.equal(killed.killed[0]?.workspace.status, "cleaned");
  assert.equal(await exists(workspacePath), false);
});
