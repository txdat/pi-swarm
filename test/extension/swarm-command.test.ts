import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities, type TUI } from "@earendil-works/pi-tui";
import { POINTER } from "../../src/ui/marks.ts";
import type { SwarmPanel } from "../../src/ui/panel.ts";
import { waitFor } from "../runtime/spawn-fixture.ts";
import {
  coordinator,
  createExtensionHarness,
  type ExtensionHarness,
  type ExtensionInstance,
  member,
  toolResult,
  writeRoster,
} from "./fixture.ts";

const fakeTui = (): TUI => ({ requestRender: () => undefined }) as unknown as TUI;

const sorted = (values: readonly string[]): string[] => [...values].sort();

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
  // No theme: the harness compares plain lines, and the styled path is covered in test/ui.
  const panel = factory(fakeTui(), undefined, {}, done);
  await panel.refresh();
  return panel;
};

const linesWith = (lines: readonly string[], needle: string): string[] =>
  lines.filter((line) => line.includes(needle));

const sectionAfter = (lines: readonly string[], heading: string): string[] => {
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) throw new Error(`no rendered heading ${JSON.stringify(heading)}`);
  const rest = lines.slice(start + 1);
  // A member line is indented, or leads with the cursor that marks the selected member.
  const isMember = (line: string): boolean => line.startsWith("  ") || line.startsWith(POINTER);
  const end = rest.findIndex((line) => line.trim() !== "" && !isMember(line));
  return end < 0 ? rest : rest.slice(0, end);
};

const sessionFileWith = async (
  cwd: string,
  dir: string,
  texts: readonly string[],
): Promise<string> => {
  await mkdir(dir, { recursive: true });
  const manager = SessionManager.create(cwd, dir);
  for (const text of texts) {
    manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  }
  const file = manager.getSessionFile();
  if (file === undefined) throw new Error("the fixture session has no file");
  return file;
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

test("guidance is injected once after activation", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const instance = await harness.start({ mode: "json" });

  const before = await instance.emit("before_agent_start", {
    messageType: "user",
    prompt: "hello",
  });
  assert.equal(before, undefined);

  await instance.command("swarm");
  const first = (await instance.emit("before_agent_start", {
    messageType: "user",
    prompt: "hello",
  })) as { message?: { customType?: string; content?: unknown; display?: boolean } };
  assert.equal(first.message?.customType, "swarm_guidance");
  assert.equal(first.message?.display, false);
  const content = String(first.message?.content);
  for (const name of ["swarm", "post_message", "read_board", "swarm_wait"]) {
    assert.ok(content.includes(name), `${name} missing from ${content}`);
  }

  const second = await instance.emit("before_agent_start", {
    messageType: "user",
    prompt: "hello",
  });
  assert.equal(second, undefined);
});

test("/swarm <goal> activates swarm mode, queues the brief, and dispatches the goal", async (t) => {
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

  const brief = (await instance.emit("before_agent_start", {
    messageType: "user",
    prompt: "fix the failing tests",
  })) as { message?: { customType?: string } };
  assert.equal(brief.message?.customType, "swarm_guidance");

  await instance.command("swarm", "report status");
  assert.deepEqual(
    instance.pi.sentUser.map((sent) => sent.content),
    ["fix the failing tests", "report status"],
  );
  assert.equal(
    await instance.emit("before_agent_start", { messageType: "user", prompt: "report status" }),
    undefined,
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
  mounted.respond([fauxAssistantMessage("acknowledged")]);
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
  harness.respond([fauxAssistantMessage("acknowledged"), fauxAssistantMessage("ready")]);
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

  assert.ok(lines.includes("Swarm: Demo · 0 working · 2 waiting · #3"), lines.join("\n"));
  assert.ok(lines.includes("Goal: Ship DC-4b — Pane first, then its skill."), lines.join("\n"));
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
  assert.ok(lines.join("\n").includes("acknowledged"), lines.join("\n"));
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

  assert.ok(lines.includes("Swarm: Demo · 0 working · 2 waiting · #2"), lines.join("\n"));
  for (const [name, state] of [
    ["coordinator", "working"],
    ["w1", "waiting"],
    ["w2", "waiting"],
  ] as const) {
    assert.ok(
      linesWith(lines, name).some((line) => line.includes(state)),
      `${name} row missing\n${lines.join("\n")}`,
    );
  }
  assert.equal(
    lines.some((line) => line.startsWith("Goal:")),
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

  assert.ok(lines.includes("Swarm: Demo · 0 working · 2 waiting · #2"), lines.join("\n"));
  for (const [name, state] of [
    ["coordinator", "working"],
    ["w1", "waiting"],
    ["w2", "waiting"],
  ] as const) {
    assert.ok(
      lines.some((line) => line.includes(name) && line.includes(state)),
      `${name} row missing\n${lines.join("\n")}`,
    );
  }
  assert.equal(
    lines.some((line) => line.startsWith("Goal:")),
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

const restoredSwarm = async (harness: ExtensionHarness): Promise<void> => {
  const w1File = await sessionFileWith(harness.repo, path.join(harness.base, "w1"), [
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
    "m7",
    "m8",
  ]);
  const w2File = await sessionFileWith(harness.repo, path.join(harness.base, "w2"), ["other"]);
  await writeRoster(harness.swarmDir, "Demo", [
    coordinator({ model: harness.modelRef }),
    member("w1", { state: "stopped", sessionFile: w1File }),
    member("w2", { state: "stopped", sessionFile: w2File }),
  ]);
};

test("the transcript preview follows the selection and keeps the last three messages", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await restoredSwarm(harness);
  const instance = await harness.start({ mode: "tui" });
  await instance.command("swarm");
  const panel = await buildOverlay(instance);

  const first = [...panel.render(100)].join("\n");
  for (const text of ["m6", "m7", "m8"]) {
    assert.ok(first.includes(text), `${text} missing\n${first}`);
  }
  assert.equal(first.includes("m5"), false, first);
  assert.ok(first.indexOf("m8") > first.indexOf("m6"), first);

  panel.selectMember("w2");
  await panel.refresh();
  const second = [...panel.render(100)].join("\n");
  assert.ok(second.includes("other"), second);
  assert.equal(second.includes("m8"), false, second);

  panel.selectMember("coordinator");
  await panel.refresh();
  const third = [...panel.render(100)].join("\n");
  assert.equal(third.includes("Preview:"), false, third);
  panel.dispose();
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

test("enter opens the whole transcript and escape walks back to the overview", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await restoredSwarm(harness);
  const instance = await harness.start({ mode: "tui" });
  await instance.command("swarm");

  const doneCalls: (undefined | unknown)[] = [];
  const panel = await buildOverlay(instance, (result) => doneCalls.push(result));
  t.after(() => panel.dispose());

  const preview = [...panel.render(100)].join("\n");
  assert.ok(preview.includes("Preview: w1"), preview);
  assert.equal(preview.includes("assistant: m1"), false, preview);

  panel.handleInput("\r");
  const full = await waitFor(
    () => [...panel.render(100)].join("\n"),
    (text) => text.includes("Transcript: w1 · 8 messages"),
    "the full transcript",
  );
  for (const text of ["m1", "m4", "m8"]) {
    assert.ok(full.includes(text), `${text} missing\n${full}`);
  }
  assert.ok(full.includes("esc back"), full);

  // Escape leaves the transcript view; a second one closes the overlay.
  panel.handleInput("\u001b");
  const back = await waitFor(
    () => [...panel.render(100)].join("\n"),
    (text) => !text.includes("Transcript:"),
    "the overview again",
  );
  assert.ok(back.includes("Preview: w1"), back);
  assert.deepEqual(doneCalls, []);

  panel.handleInput("\u001b");
  assert.deepEqual(doneCalls, [undefined]);
});

test("escape closes the overlay and arrows stay within the roster", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  await restoredSwarm(harness);
  const instance = await harness.start({ mode: "tui" });
  await instance.command("swarm");

  const doneCalls: (undefined | unknown)[] = [];
  const panel = await buildOverlay(instance, (result) => doneCalls.push(result));

  panel.handleInput("\u001b[A");
  const afterUp = [...panel.render(100)].join("\n");
  // The first worker is already selected, so up stays on it instead of wrapping to the coordinator.
  assert.ok(afterUp.includes(`${POINTER} 🛑 w1`), afterUp);
  assert.equal(doneCalls.length, 0);

  panel.handleInput("\u001b[B");
  panel.handleInput("\u001b[B");
  const afterDown = [...panel.render(100)].join("\n");
  // The last worker takes the selection, and the third down press is clamped there.
  assert.ok(afterDown.includes(`${POINTER} 🛑 w2`), afterDown);
  assert.equal(doneCalls.length, 0);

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
  harness.respond([fauxAssistantMessage("acknowledged")]);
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

test("k in the overlay kills the selected worker after a confirmation", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  harness.respond([fauxAssistantMessage("acknowledged")]);
  const instance = await harness.start({ mode: "tui" });
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();
  await instance.command("swarm");
  const panel = await buildOverlay(instance);
  t.after(() => panel.dispose());

  panel.handleInput("k");
  assert.ok([...panel.render(100)].join("\n").includes("Kill w1?"));

  panel.handleInput("y");
  const lines = await waitFor(
    () => panel.render(100).join("\n"),
    (text) => text.includes("killed w1"),
    "the kill notice",
    5000,
  );
  assert.ok(lines.includes("killed w1"), lines);

  const status = toolResult<{ members: { name: string; state: string }[]; killedCount: number }>(
    await instance.call("swarm", { action: "status" }),
  );
  assert.equal(
    status.members.some((row) => row.name === "w1"),
    false,
    JSON.stringify(status),
  );
  assert.equal(status.killedCount, 1, JSON.stringify(status));
});

test("the overlay draws a live worker from memory and a stopped member from its file", async (t) => {
  const harness = await createExtensionHarness();
  t.after(harness.cleanup);
  const w2File = await sessionFileWith(harness.repo, path.join(harness.base, "w2"), ["other"]);
  await writeRoster(harness.swarmDir, "Demo", [
    coordinator({ model: harness.modelRef }),
    member("w2", { state: "stopped", sessionFile: w2File }),
  ]);
  const instance = await harness.start({ mode: "tui" });
  harness.respond([fauxAssistantMessage("acknowledged")]);
  await spawn(instance, harness.modelRef, "w1");
  await harness.sessionFor("w1").waitForIdle();
  // The roster order is the spawned row's, so the overlay opens on `w2` and the test selects `w1`.
  const liveFile = harness.sessionFor("w1").sessionManager.getSessionFile();
  if (liveFile === undefined) throw new Error("the spawned worker has no session file");
  const stale = await sessionFileWith(harness.repo, path.join(harness.base, "stale"), [
    "stale file text",
  ]);
  await writeFile(liveFile, await readFile(stale, "utf8"));

  await instance.command("swarm");
  await instance.command("swarm");
  const call = instance.uiCalls.custom.at(-1);
  if (call === undefined) throw new Error("no overlay was opened");
  const factory = call[0] as (
    tui: TUI,
    theme: unknown,
    keybindings: unknown,
    done: (result: undefined) => void,
  ) => SwarmPanel;
  const panel = factory(fakeTui(), undefined, {}, () => undefined);
  t.after(() => panel.dispose());
  panel.selectMember("w1");
  await panel.refresh();

  const first = [...panel.render(100)].join("\n");
  assert.ok(first.includes("Preview: w1"), first);
  assert.ok(first.includes("user: work"), first);
  assert.ok(first.includes("assistant: acknowledged"), first);
  // The live member's own file holds other bytes; a live draw never opens it.
  assert.equal(first.includes("stale file text"), false, first);
  assert.equal(first.includes("other"), false, first);

  panel.selectMember("w2");
  await panel.refresh();
  const second = [...panel.render(100)].join("\n");
  assert.ok(second.includes("Preview: w2"), second);
  assert.ok(second.includes("user: other"), second);
  assert.equal(second.includes("assistant: acknowledged"), false, second);
});
