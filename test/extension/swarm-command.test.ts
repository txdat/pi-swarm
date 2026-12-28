import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  resetCapabilitiesCache,
  setCapabilities,
  setKeybindings,
  type TUI,
} from "@earendil-works/pi-tui";
import { COORDINATOR_SWARM_GUARD } from "../../src/extension/index.ts";
import { PLAIN } from "../../src/ui/overview.ts";
import type { SwarmPanel } from "../../src/ui/panel.ts";
import { waitFor } from "../runtime/spawn-fixture.ts";
import {
  ensureTheme,
  expandKeys,
  strip,
  fakeTui as transcriptTui,
} from "../ui/transcript-fixture.ts";
import {
  coordinator,
  createExtensionHarness,
  type ExtensionHarness,
  type ExtensionInstance,
  member,
  writeRoster,
} from "./fixture.ts";

const fakeTui = (): TUI => ({ requestRender: () => undefined }) as unknown as TUI;

const sorted = (values: readonly string[]): string[] => [...values].sort();

/** A worker turn that parks itself, so no silent-worker notice moves the board the UI shows. */
const standingBy = () => [fauxAssistantMessage([fauxToolCall("swarm_wait", {})])];

const spawn = async (instance: ExtensionInstance, model: string, name: string): Promise<void> => {
  await instance.call("swarm", { action: "add", name, brief: "work", model });
};

const buildOverlay = async (
  instance: ExtensionInstance,
  done: (result: undefined) => void = () => undefined,
): Promise<SwarmPanel> => {
  const call = instance.uiCalls.custom.at(-1);
  if (call === undefined) throw new Error("no overlay was opened");
  const factory = call[0] as (
    tui: TUI,
    theme: unknown,
    keybindings: unknown,
    done: (result: undefined) => void,
  ) => SwarmPanel;
  ensureTheme();
  const panel = factory(transcriptTui(24), PLAIN, expandKeys, done);
  await panel.refresh();
  return panel;
};

const linesWith = (lines: readonly string[], needle: string): string[] =>
  lines.filter((line) => line.includes(needle));

const sectionAfter = (lines: readonly string[], heading: string): string[] => {
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) throw new Error(`no rendered heading ${JSON.stringify(heading)}`);
  const rest = lines.slice(start + 1);
  const isMember = (line: string): boolean => line.startsWith("  ") || line.startsWith("▸ ");
  const end = rest.findIndex((line) => line.trim() !== "" && !isMember(line));
  return end < 0 ? rest : rest.slice(0, end);
};

test("/swarm activates swarm mode in a headless session and stays inert when repeated", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "json" });

  await instance.command("swarm");
  const active = sorted(instance.activeTools());
  assert.deepEqual(active, ["post_message", "read", "read_board", "swarm", "swarm_wait"]);
  assert.deepEqual(instance.uiCalls.notify, []);
  assert.deepEqual(instance.uiCalls.setWidget, []);
  assert.deepEqual(instance.uiCalls.setStatus, []);
  assert.deepEqual(instance.uiCalls.custom, []);

  await instance.command("swarm");
  assert.deepEqual(sorted(instance.activeTools()), active);
  assert.deepEqual(instance.uiCalls.notify, []);
  assert.deepEqual(instance.uiCalls.setWidget, []);
  assert.deepEqual(instance.uiCalls.setStatus, []);
  assert.deepEqual(instance.uiCalls.custom, []);
});

test("/swarm opens the overlay once the swarm is active in the TUI", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });

  await instance.command("swarm");
  assert.equal(instance.uiCalls.custom.length, 0);
  assert.equal(instance.uiCalls.setWidget.length, 1);
  assert.equal(instance.uiCalls.setWidget[0][0], "swarm");
  assert.equal(typeof instance.uiCalls.setWidget[0][1], "function");
  assert.ok(instance.uiCalls.setStatus.length >= 1);
  const activeAfterFirst = sorted(instance.activeTools());

  await instance.command("swarm");
  assert.equal(instance.uiCalls.custom.length, 1);
  assert.equal(typeof instance.uiCalls.custom[0][0], "function");
  // The overlay is full-page, so it paints over the transcript instead of floating above it.
  assert.deepEqual(instance.uiCalls.custom[0][1], {
    overlay: true,
    overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
  });
  assert.deepEqual(sorted(instance.activeTools()), activeAfterFirst);
});

test("coordinator guidelines ride on the post_message tool and inject no before_agent_start message", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "json" });

  // The guidelines live on one tool, which is active from the start like every swarm tool.
  assert.equal(instance.tools.get("swarm")?.promptGuidelines, undefined);
  assert.ok(instance.activeTools().includes("post_message"));
  const guidelines = instance.tools.get("post_message")?.promptGuidelines ?? [];
  assert.ok(guidelines.length > 0);
  assert.equal(guidelines[0], COORDINATOR_SWARM_GUARD);
  const combined = guidelines.join(" ");
  assert.ok(combined.includes(COORDINATOR_SWARM_GUARD));
  for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
    assert.ok(combined.includes(name), `${name} missing from ${combined}`);
  }
  assert.match(combined, /To wait for workers, end your turn/);
  assert.match(combined, /Never poll with `sleep`/);

  await instance.command("swarm");
  assert.equal(
    await instance.emit("before_agent_start", { messageType: "user", prompt: "hello" }),
    undefined,
  );
});

test("/swarm <goal> activates swarm mode and dispatches the goal", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });

  await instance.command("swarm", "  fix the failing tests  ");

  assert.deepEqual(sorted(instance.activeTools()), [
    "post_message",
    "read",
    "read_board",
    "swarm",
    "swarm_wait",
  ]);
  assert.deepEqual(instance.pi.sentUser, [
    { content: "fix the failing tests", options: undefined },
  ]);
  assert.deepEqual(instance.uiCalls.custom, []);

  await instance.command("swarm", "report status");
  assert.deepEqual(
    instance.pi.sentUser.map((sent) => sent.content),
    ["fix the failing tests", "report status"],
  );
});

test("/swarm <goal> queues the goal as a follow-up while the session streams", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "json", idle: false });

  await instance.command("swarm", "fix the failing tests");

  assert.deepEqual(instance.pi.sentUser, [
    { content: "fix the failing tests", options: { deliverAs: "followUp" } },
  ]);
});

test("/swarm with no goal activates visibly and dispatches nothing", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });

  await instance.command("swarm", "   ");

  assert.deepEqual(instance.pi.sentUser, []);
  assert.equal(instance.uiCalls.notify.length, 1);
  assert.match(String(instance.uiCalls.notify[0][0]), /swarm mode/i);
  assert.equal(instance.uiCalls.notify[0][1], "info");
  assert.equal(instance.uiCalls.custom.length, 0);
});

test("the widget and status mount only for an active swarm in the TUI", async (t) => {
  const mounted = await createExtensionHarness();
  t.after(mounted.cleanup);
  mounted.respond(standingBy());
  const tui = await mounted.start({ mode: "tui" });
  await spawn(tui, mounted.modelRef, "w1");
  await mounted.sessionFor("w1").waitForIdle();
  await tui.call("swarm", { action: "title", title: "Demo" });
  await tui.call("post_message", { text: "status please" });

  assert.equal(tui.uiCalls.setWidget.length, 1);
  assert.equal(tui.uiCalls.setWidget[0][0], "swarm");
  assert.equal(typeof tui.uiCalls.setWidget[0][1], "function");
  const factory = tui.uiCalls.setWidget[0][1] as (tui: TUI) => SwarmPanel;
  const panel = factory(fakeTui());
  await panel.refresh();
  assert.equal(panel.render(80)[0], "swarm · Demo · 0 working · 1 waiting · #2");
  assert.deepEqual(tui.uiCalls.setStatus.at(-1), ["swarm", "#2 coordinator: status please"]);
  panel.dispose();

  const headless = await createExtensionHarness();
  t.after(headless.cleanup);
  headless.respond([fauxAssistantMessage("acknowledged")]);
  const json = await headless.start({ mode: "json" });
  await spawn(json, headless.modelRef, "w1");
  await headless.sessionFor("w1").waitForIdle();
  assert.deepEqual(json.uiCalls.setWidget, []);
  assert.deepEqual(json.uiCalls.setStatus, []);

  const idle = await createExtensionHarness();
  t.after(idle.cleanup);
  const idleTui = await idle.start({ mode: "tui" });
  assert.deepEqual(idleTui.uiCalls.setWidget, []);
  assert.deepEqual(idleTui.uiCalls.setStatus, []);

  const restored = await createExtensionHarness();
  t.after(restored.cleanup);
  await writeRoster(restored.swarmDir, "Restored", [
    coordinator({ model: restored.modelRef }),
    member("w1", { state: "stopped" }),
  ]);
  const restoredTui = await restored.start({ mode: "tui" });
  assert.equal(restoredTui.uiCalls.setWidget.length, 1);
  assert.equal(typeof restoredTui.uiCalls.setWidget[0][1], "function");
  assert.equal(restoredTui.uiCalls.setStatus.length, 1);

  await tui.emit("session_shutdown", { reason: "quit" });
  assert.deepEqual(tui.uiCalls.setWidget.at(-1), ["swarm", undefined]);
  assert.deepEqual(tui.uiCalls.setStatus.at(-1), ["swarm", undefined]);
});

const planFixture = {
  goal: { title: "Ship DC-4b", line: "Pane first, then its skill." },
  tasks: { w1: "Render the pane", w2: "Document the pane" },
  threads: [
    { id: "t1", title: "Pane", goal: "Pane ships", tasks: ["w1"] },
    { id: "t2", title: "Skill", goal: "Skill ships", tasks: ["w2"] },
  ],
};

const spawnTwo = async (
  harness: ExtensionHarness,
  instance: ExtensionInstance,
  title: string,
): Promise<void> => {
  harness.respond([...standingBy(), ...standingBy()]);
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();
  await spawn(instance, harness.modelRef, "w2");
  await harness.sessionFor("w2").waitForIdle();
  await instance.call("swarm", { action: "title", title });
};

test("the overlay renders a valid plan.json grouped by outcome", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });
  await spawnTwo(harness, instance, "Demo");
  await instance.call("post_message", {
    text: "Screenshot: /tmp/shot.png | header renders",
  });
  await writeFile(path.join(harness.swarmDir, "plan.json"), JSON.stringify(planFixture));
  setCapabilities({ images: null, trueColor: false, hyperlinks: true });
  t.after(() => resetCapabilitiesCache());

  await instance.command("swarm");
  await instance.command("swarm");
  const panel = await buildOverlay(instance);
  const lines = [...panel.render(100)];
  panel.dispose();

  assert.ok(
    lines.some((line) => line.includes("Swarm: Demo · 0 working · 2 waiting · #3")),
    lines.join("\n"),
  );
  assert.ok(
    lines.some((line) => line.includes("Goal: Ship DC-4b — Pane first, then its skill.")),
    lines.join("\n"),
  );
  assert.ok(
    sectionAfter(lines, "Outcome: Pane — Pane ships").some(
      (line) => line.includes("w1") && line.includes("Render the pane"),
    ),
    lines.join("\n"),
  );
  assert.ok(
    sectionAfter(lines, "Outcome: Skill — Skill ships").some(
      (line) => line.includes("w2") && line.includes("Document the pane"),
    ),
    lines.join("\n"),
  );
  assert.ok(
    sectionAfter(lines, "Unassigned").some((line) => line.includes("coordinator")),
    lines.join("\n"),
  );
  const feed = lines.filter((line) => line.trim().startsWith("#"));
  assert.ok(feed.length >= 1, lines.join("\n"));
  assert.ok(
    feed.some((line) => line.includes("file:///tmp/shot.png")),
    lines.join("\n"),
  );
});

test("the overlay falls back to the flat roster without plan.json", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });
  await spawnTwo(harness, instance, "Demo");

  await instance.command("swarm");
  const panel = await buildOverlay(instance);
  const lines = [...panel.render(100)];
  panel.dispose();

  assert.ok(
    lines.some((line) => line.includes("Swarm: Demo · 0 working · 2 waiting · #2")),
    lines.join("\n"),
  );
  for (const [name, state] of [
    ["coordinator", "waiting"],
    ["w1", "waiting"],
    ["w2", "waiting"],
  ] as const) {
    assert.ok(
      linesWith(lines, name).some((line) => line.includes(state)),
      `${name} row missing\n${lines.join("\n")}`,
    );
  }
  assert.equal(
    lines.some((line) => line.includes("Goal:")),
    false,
    lines.join("\n"),
  );
  assert.equal(
    lines.some((line) => line.startsWith("Outcome:")),
    false,
    lines.join("\n"),
  );
});

test("the overlay falls back to the flat roster when plan.json is malformed", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });
  await spawnTwo(harness, instance, "Demo");
  const planFile = path.join(harness.swarmDir, "plan.json");
  await writeFile(planFile, "{ not json");

  await instance.command("swarm");
  const panel = await buildOverlay(instance);
  const lines = [...panel.render(100)];
  panel.dispose();

  assert.ok(
    lines.some((line) => line.includes("Swarm: Demo · 0 working · 2 waiting · #2")),
    lines.join("\n"),
  );
  for (const [name, state] of [
    ["coordinator", "waiting"],
    ["w1", "waiting"],
    ["w2", "waiting"],
  ] as const) {
    assert.ok(
      lines.some((line) => line.includes(name) && line.includes(state)),
      `${name} row missing\n${lines.join("\n")}`,
    );
  }
  assert.equal(
    lines.some((line) => line.includes("Goal:")),
    false,
    lines.join("\n"),
  );
  assert.equal(
    lines.some((line) => line.startsWith("Outcome:")),
    false,
    lines.join("\n"),
  );
  assert.equal(await readFile(planFile, "utf8"), "{ not json");
});

test("the bundled skill documents the plan.json contract", async () => {
  const text = await readFile(path.resolve("skills/swarm-pane/SKILL.md"), "utf8");
  assert.match(text, /^---\n[\s\S]*?name: swarm-pane\n/);
  assert.match(text, /^---\n[\s\S]*?description: .+\n/);
  for (const field of ["goal", "threads", "tasks"]) {
    assert.ok(text.includes(field), `${field} missing`);
  }
  assert.ok(text.includes("Screenshot: <path> | <caption>"));
});

test("escape closes the overlay cleanly", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await writeRoster(harness.swarmDir, "Demo", [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped" }),
    member("w2", { state: "stopped" }),
  ]);
  const instance = await harness.start({ mode: "tui" });
  await instance.command("swarm");

  const doneCalls: (undefined | unknown)[] = [];
  const panel = await buildOverlay(instance, (result) => doneCalls.push(result));
  panel.handleInput("\u001b");
  assert.deepEqual(doneCalls, [undefined]);
  panel.dispose();
});

const deferredTui = (): { tui: TUI; next: () => Promise<void>; count: () => number } => {
  let resolve: (() => void) | undefined;
  let count = 0;
  return {
    tui: {
      requestRender: () => {
        count += 1;
        const pending = resolve;
        resolve = undefined;
        pending?.();
      },
    } as unknown as TUI,
    next: () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
    count: () => count,
  };
};

test("the mounted widget refreshes on board and roster changes without waiting for the interval", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond(standingBy());
  const instance = await harness.start({ mode: "tui" });
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();

  const factory = instance.uiCalls.setWidget[0][1] as (tui: TUI) => SwarmPanel;
  const host = deferredTui();
  const panel = factory(host.tui);
  t.after(() => panel.dispose());
  await panel.refresh();
  assert.equal(host.count(), 0);

  await instance.call("post_message", { text: "status please" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(instance.uiCalls.setStatus.at(-1), ["swarm", "#2 coordinator: status please"]);
  assert.ok(host.count() >= 1);

  const before = host.count();
  await instance.call("swarm", { action: "title", title: "Demo" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(instance.uiCalls.setStatus.at(-1), ["swarm", "#2 coordinator: status please"]);
  assert.ok(host.count() > before);
});

test("opening the overlay triggers an initial refresh so plan and posts appear without pressing r", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "tui" });
  await spawnTwo(harness, instance, "Demo");
  await writeFile(path.join(harness.swarmDir, "plan.json"), JSON.stringify(planFixture));

  await instance.command("swarm");
  const call = instance.uiCalls.custom.at(-1);
  if (call === undefined) throw new Error("no overlay was opened");
  const factory = call[0] as (
    tui: TUI,
    theme: unknown,
    keybindings: unknown,
    done: (result: undefined) => void,
  ) => SwarmPanel;
  const host = deferredTui();
  const panel = factory(host.tui, undefined, {}, () => undefined);
  t.after(() => panel.dispose());

  // Wait for the initial refresh scheduled by openOverlay to trigger a redraw (no manual refresh or `r`).
  if (host.count() === 0) await host.next();
  const lines = [...panel.render(100)].join("\n");
  assert.ok(lines.includes("Goal: Ship DC-4b"), lines);
  assert.ok(lines.includes("#1 coordinator: @w1 work"), lines);
});

test("alt+s opens the overlay only for an active swarm in the TUI", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start({ mode: "tui" });
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();

  const shortcut = instance.pi.shortcuts.get("alt+s");
  assert.ok(shortcut !== undefined, "alt+s is not registered");
  assert.ok((shortcut.description ?? "") !== "");

  await instance.shortcut("alt+s");
  assert.equal(instance.uiCalls.custom.length, 1);
  assert.equal(typeof instance.uiCalls.custom[0][0], "function");
  // The overlay is full-page, so it paints over the transcript instead of floating above it.
  assert.deepEqual(instance.uiCalls.custom[0][1], {
    overlay: true,
    overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
  });

  const inactive = await createExtensionHarness();
  t.after(inactive.cleanup);
  const inactiveTui = await inactive.start({ mode: "tui" });
  await inactiveTui.shortcut("alt+s");
  assert.deepEqual(inactiveTui.uiCalls.custom, []);
  assert.deepEqual(inactiveTui.uiCalls.setWidget, []);
  assert.deepEqual(inactiveTui.uiCalls.setStatus, []);
  assert.deepEqual(inactiveTui.uiCalls.notify, []);

  const headless = await createExtensionHarness();
  t.after(headless.cleanup);
  headless.respond([fauxAssistantMessage("acknowledged")]);
  const json = await headless.start({ mode: "json" });
  await spawn(json, headless.modelRef, "w1");
  await headless.sessionFor("w1").waitForIdle();
  await json.shortcut("alt+s");
  assert.deepEqual(json.uiCalls.custom, []);

  await instance.emit("session_shutdown", { reason: "quit" });
  await instance.shortcut("alt+s");
  assert.equal(instance.uiCalls.custom.length, 1);
});

const writeSession = (cwd: string, dir: string): string => {
  const saved = SessionManager.create(cwd, dir);
  saved.appendMessage({ role: "user", content: "#1 coordinator: draft it", timestamp: Date.now() });
  saved.appendMessage(fauxAssistantMessage("drafted"));
  const file = saved.getSessionFile();
  if (file === undefined) throw new Error("the session was not persisted");
  return file;
};

test("/swarm opens a stopped worker's transcript from its file, and headless mode opens none", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const file = writeSession(harness.repo, harness.base);
  await writeRoster(harness.swarmDir, "Demo", [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: file }),
  ]);
  const instance = await harness.start({ mode: "tui" });
  await instance.command("swarm");
  await instance.command("swarm");

  const panel = await buildOverlay(instance);
  panel.handleInput("\r");
  await panel.settled();
  const lines = strip(panel.render(100));
  assert.ok(lines[0].startsWith("w1 · "), lines[0]);
  assert.ok(lines[0].endsWith("from file"), lines[0]);
  assert.ok(lines.some((line) => line.includes("draft it")));
  assert.ok(lines.some((line) => line.trim() === "wake"));
  assert.ok(lines.some((line) => line.includes("drafted")));
  panel.dispose();

  const headless = await harness.start({ mode: "json" });
  await headless.command("swarm");
  await headless.command("swarm");
  assert.deepEqual(headless.uiCalls.custom, []);
});

test("tool rows in the overlay name the expand key the host passed, not an empty one", async (t) => {
  const previous = getKeybindings();
  t.after(() => setKeybindings(previous));
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const saved = SessionManager.create(harness.repo, harness.base);
  saved.appendMessage({ role: "user", content: "#1 coordinator: list it", timestamp: Date.now() });
  saved.appendMessage(
    fauxAssistantMessage([fauxToolCall("bash", { command: "seq 1 12" }, { id: "b1" })], {
      stopReason: "toolUse",
    }),
  );
  saved.appendMessage({
    role: "toolResult",
    toolCallId: "b1",
    toolName: "bash",
    content: [
      { type: "text", text: Array.from({ length: 12 }, (_, index) => `${index + 1}`).join("\n") },
    ],
    isError: false,
    timestamp: Date.now(),
  });
  const file = saved.getSessionFile();
  if (file === undefined) throw new Error("the session was not persisted");
  await writeRoster(harness.swarmDir, "Demo", [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: file }),
  ]);
  const instance = await harness.start({ mode: "tui" });
  await instance.command("swarm");
  await instance.command("swarm");

  const panel = await buildOverlay(instance);
  panel.handleInput("\r");
  await panel.settled();
  const lines = strip(panel.render(100));
  const hint = lines.find((line) => line.includes("earlier lines"));
  assert.ok(hint !== undefined, lines.join("\n"));
  assert.match(hint, /ctrl\+e to expand/);
  panel.dispose();
});

test("the real wiring streams a live worker and switches to its file when it is killed", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("standing by")]);
  const instance = await harness.start({ mode: "tui" });
  await instance.command("swarm");
  await instance.call("swarm", { action: "add", name: "w1", brief: "go", model: harness.modelRef });
  const session = () => harness.sessions.get("w1")?.at(-1);
  await waitFor(
    () => session(),
    (value) => value !== undefined,
    "the w1 session",
  );
  await session()?.waitForIdle();
  await instance.command("swarm");

  const panel = await buildOverlay(instance);
  panel.handleInput("\r");
  const first = strip(panel.render(100));
  assert.ok(first[0].startsWith("w1 · ") && first[0].endsWith("live"), first[0]);
  assert.ok(first.some((line) => line.includes("standing by")));

  harness.respond([fauxAssistantMessage("pong")]);
  await instance.call("post_message", { text: "@w1 ping" });
  await waitFor(
    () => harness.prompts.get("w1")?.length ?? 0,
    (count) => count >= 2,
    "the wake prompt",
  );
  await session()?.waitForIdle();
  const second = strip(panel.render(100));
  assert.equal(second.filter((line) => line.includes("pong")).length, 1);
  assert.ok(second[0].endsWith("live"), second[0]);

  await instance.call("swarm", { action: "kill", name: "w1" });
  await panel.settled();
  const third = strip(panel.render(100));
  assert.ok(third[0].includes("killed") && third[0].endsWith("from file"), third[0]);
  assert.ok(third.some((line) => line.includes("pong")));
  panel.dispose();
});

test("the swarm-pane skill documents the transcript view", async () => {
  const skill = await readFile(path.resolve("skills/swarm-pane/SKILL.md"), "utf8");
  for (const needle of ["enter", "esc", "↑↓", "app.tools.expand", "never prompts"]) {
    assert.ok(skill.includes(needle), `${needle} missing`);
  }
});
