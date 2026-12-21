import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createSwarmExtension, type SwarmExtensionHandle } from "../../src/extension/index.ts";
import { SwarmSession } from "../../src/extension/session.ts";
import { waitFor } from "../runtime/spawn-fixture.ts";
import {
  coordinator,
  createExtensionHarness,
  member,
  parsePost,
  parseStatus,
  writeRoster,
} from "./fixture.ts";

test("failed revival warnings are capped on the post receipt (F54)", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const rows = [coordinator({ model: harness.modelRef, parkedOn: 0, readSeq: 0 })];
  for (let index = 1; index <= 80; index += 1) {
    rows.push(
      member(`s${index}`, {
        state: "stopped",
        status: "stopped",
        model: harness.modelRef,
        sessionFile: `/tmp/missing-${index}.jsonl`,
        workspaceRecord: {
          mode: "inherit",
          path: harness.repo,
          managed: false,
          cleanupPending: false,
          repoRoot: null,
        },
        parkedOn: 0,
        readSeq: 0,
      }),
    );
  }
  await writeRoster(harness.swarmDir, null, rows);
  const instance = await harness.start();
  const receipt = parsePost(await instance.call("post_message", { text: "@all wake" }));
  assert.ok(receipt.warnings.length <= 9);
  assert.ok(receipt.warnings.join("\n").length < 4_000);
});

test("a failed revival preserves an anything-mode park (F58)", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, null, [
    coordinator({ model: harness.modelRef, parkedOn: 0, readSeq: 0 }),
    member("w1", {
      state: "stopped",
      status: "stopped",
      model: "gone/model",
      sessionFile: "/tmp/missing-session.jsonl",
      workspaceRecord: {
        mode: "inherit",
        path: harness.repo,
        managed: false,
        cleanupPending: false,
        repoRoot: null,
      },
      parkedOn: 0,
      parkedMode: "anything",
      readSeq: 0,
    }),
  ]);
  const instance = await harness.start();
  const receipt = parsePost(await instance.call("post_message", { text: "@w1 wake" }));
  assert.ok(receipt.warnings.length > 0);
  const status = parseStatus(await instance.call("swarm", { action: "status" }));
  const row = status.members.find((entry) => entry.name === "w1");
  assert.equal(row?.parkedMode, "anything");
});

test("a spawn outliving quit's shutdown deadline does not recreate the swarm directory (F69)", async (t) => {
  let entered = false;
  let release: () => void = () => undefined;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const harness = await createExtensionHarness({
    beforeSession: async (request) => {
      if (request.name === "w1") {
        entered = true;
        await held;
      }
    },
  });
  t.after(harness.cleanup);
  const instance = await harness.start({ shutdownTimeoutMs: 20 });
  const added = instance
    .call("swarm", { action: "add", name: "w1", brief: "b", model: harness.modelRef })
    .catch((error: unknown) => error);
  await waitFor(
    () => entered,
    (value) => value,
    "held worker session",
  );
  await instance.emit("session_shutdown", { reason: "quit" });
  release();
  await added;
  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(stat(harness.swarmDir), { code: "ENOENT" });
});

test("reload after a coordinator wake flush before agent_start redelivers the mention (F70)", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([
    fauxAssistantMessage([fauxToolCall("post_message", { text: "@coordinator ping" })]),
    fauxAssistantMessage("w1 settled"),
  ]);
  const first = await harness.start();
  await first.call("swarm", {
    action: "add",
    name: "w1",
    brief: "say hi",
    model: harness.modelRef,
  });
  await harness.sessionFor("w1").waitForIdle();
  await waitFor(
    () => first.pi.sent.length,
    (count) => count >= 1,
    "coordinator wake flush",
  );
  // No agent_start yet: the turn has not started.
  await first.emit("session_shutdown", { reason: "reload" });

  const second = await harness.start({ sessionId: harness.sessionId });
  await waitFor(
    () => second.pi.sent.length,
    (count) => count >= 1,
    "redelivered coordinator wake",
  );
  assert.match(String(second.pi.sent[0]?.message.content), /w1: @coordinator ping/);
});

test("overlapping session_start and session_shutdown close the stale session (F65)", async (t) => {
  const closed: string[] = [];
  const bound = (tag: string): SwarmSession =>
    ({
      active: false,
      close: async (options: { discard?: boolean }) => {
        closed.push(`${tag}:${options.discard === true ? "discard" : "keep"}`);
      },
      watchdog: { start() {}, stop() {}, dispose() {} },
      roster: {
        members: () => [{ name: "coordinator", model: "p/m", status: "active", state: "waiting" }],
        update: async () => ({}),
      },
      actions: {},
      watch: () => () => undefined,
      swarmDir: `/tmp/${tag}`,
      board: {
        parkState: () => undefined,
        park() {},
        counters: () => ({ readSeq: 0 }),
        isParked: () => false,
        head: () => 0,
        wait: () => ({ status: "parked", since: 0, mentionsOnly: true }),
        watch: () => () => undefined,
      },
    }) as unknown as SwarmSession;

  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  let calls = 0;
  const original = SwarmSession.open;
  SwarmSession.open = async (options) => {
    calls += 1;
    if (calls === 1) {
      await gate;
      return bound(`first:${options.sessionId}`);
    }
    return bound(`second:${options.sessionId}`);
  };
  t.after(() => {
    SwarmSession.open = original;
  });

  const handlers = new Map<string, ((event: unknown, ctx: unknown) => Promise<void> | void)[]>();
  const pi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool: () => undefined,
    registerCommand: () => undefined,
    registerShortcut: () => undefined,
    getSettings: () => ({}),
    getActiveTools: () => [],
    setActiveTools: () => undefined,
    sendMessage: () => undefined,
    sendUserMessage: () => undefined,
    setModel: async () => true,
  };
  const ctx = {
    mode: "json",
    cwd: "/tmp",
    ui: { notify: () => undefined, setWidget: () => undefined, setStatus: () => undefined },
    sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
    modelRegistry: { getAvailable: () => [], getAll: () => [], find: () => undefined },
    scopedModels: [],
    model: { provider: "p", id: "m" },
    isIdle: () => true,
  };
  const handle: SwarmExtensionHandle = createSwarmExtension(pi as never, {
    agentDir: "/tmp/does-not-matter",
  });
  const emit = async (event: string, payload: unknown = {}) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler({ type: event, ...((payload as object) ?? {}) }, ctx);
    }
  };
  const start1 = emit("session_start", { reason: "startup" });
  await emit("session_shutdown", { reason: "reload" });
  await emit("session_start", { reason: "reload" });
  release();
  await start1;
  assert.match(handle.current()?.swarmDir ?? "", /^\/tmp\/second:/);
  assert.deepEqual(closed, ["first:s:keep"]);
});

test("a stopped model switch racing a revival never leaves session and roster models diverged (F57)", async (t) => {
  let hold = false;
  let entered = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const harness = await createExtensionHarness({
    beforeSession: async (request) => {
      if (hold && request.name === "w1") {
        entered = true;
        await gate;
      }
    },
  });
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("hi")]);
  const first = await harness.start();
  await first.call("swarm", { action: "add", name: "w1", brief: "hi", model: harness.modelRef });
  await harness.sessionFor("w1").waitForIdle();
  await first.emit("session_shutdown", { reason: "reload" });
  const second = await harness.start({ sessionId: harness.sessionId });
  hold = true;
  harness.respond([fauxAssistantMessage("woken")]);
  const posted = second.call("post_message", { text: "@w1 wake" });
  await waitFor(
    () => entered,
    (value) => value,
    "held revival session",
  );
  const switching = second
    .call("swarm", { action: "model", name: "w1", model: harness.modelRefFor("faux-2") })
    .catch((error: unknown) => error);
  release();
  await posted;
  const outcome = await switching;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const live = harness.sessions.get("w1")?.at(-1);
  assert.ok(live !== undefined);
  const status = parseStatus(await second.call("swarm", { action: "status" }));
  const row = status.members.find((member) => member.name === "w1");
  if (outcome instanceof Error) {
    assert.match(outcome.message, /working|finish/);
    assert.equal(live.model?.id, "faux-1");
    assert.equal(row?.model, harness.modelRef);
  } else {
    assert.equal(live.model?.id, "faux-2");
    assert.equal(row?.model, harness.modelRefFor("faux-2"));
  }
});
