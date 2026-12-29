import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import type { BoardPost } from "../../src/board/board-store.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import {
  BANNER_MIN_ROWS,
  BANNER_MIN_WIDTH,
  PLAIN,
  SWARM_BANNER,
  type SwarmPanelSource,
} from "../../src/ui/overview.ts";
import { SwarmPanel } from "../../src/ui/panel.ts";
import { type PlanView, readPlan } from "../../src/ui/plan.ts";
import {
  ensureTheme,
  expandKeys,
  type FakeTranscripts,
  fakeTranscripts,
  fakeTui,
  settingsDefaults,
  snapshot,
  strip,
  member as transcriptMember,
  user,
} from "./transcript-fixture.ts";

const deferredTui = (): {
  tui: Pick<TUI, "requestRender">;
  next: (timeoutMs?: number) => Promise<void>;
  count: () => number;
} => {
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
    },
    next: (timeoutMs = 2000) =>
      new Promise<void>((done, fail) => {
        const timer = setTimeout(() => {
          resolve = undefined;
          fail(new Error("the panel requested no redraw"));
        }, timeoutMs);
        resolve = () => {
          clearTimeout(timer);
          done();
        };
      }),
    count: () => count,
  };
};

const member = (name: string, overrides: Partial<RosterMember> = {}): RosterMember => ({
  name,
  status: "active",
  state: "waiting",
  model: "faux/faux-1",
  spawner: name === "coordinator" ? null : "coordinator",
  depth: name === "coordinator" ? 0 : 1,
  sessionFile: null,
  workspaceRecord: null,
  parkedOn: null,
  parkedMode: null,
  ...overrides,
});

const post = (seq: number, text: string): BoardPost => ({
  seq,
  ts: "2025-01-01T00:00:00.000Z",
  member: "w1",
  text,
  mentions: [],
});

interface FakeSource {
  readonly source: SwarmPanelSource;
  planCalls: () => number;
  listeners: Set<() => void>;
  setPosts: (posts: readonly BoardPost[]) => void;
  setPlan: (plan: PlanView | null) => void;
  notify: () => void;
}

const fakeSource = (options: {
  members: readonly RosterMember[];
  planFile?: string;
  plan?: PlanView | null;
  transcripts?: FakeTranscripts;
}): FakeSource => {
  let posts: readonly BoardPost[] = [post(7, "hello")];
  let plan: PlanView | null = options.plan ?? {
    goal: { title: "G", line: "" },
    threads: [],
    tasks: {},
  };
  let planCalls = 0;
  const listeners = new Set<() => void>();
  const source: SwarmPanelSource = {
    title: () => "Demo",
    members: () => options.transcripts?.source.members() ?? options.members,
    posts: (limit: number) => posts.slice(-limit),
    plan: async (): Promise<PlanView | null> => {
      planCalls += 1;
      return options.planFile === undefined ? plan : readPlan(options.planFile);
    },
    planFile: options.planFile ?? "/nonexistent/plan.json",
    watch: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    baseDir: "/work",
    transcript: (name) => options.transcripts?.source.transcript(name),
    liveSessionId: (name) => options.transcripts?.source.liveSessionId(name),
    observe: (name, listener) => options.transcripts?.source.observe(name, listener),
    sessionFile: (name) => options.transcripts?.source.sessionFile(name),
  };
  return {
    source,
    planCalls: () => planCalls,
    listeners,
    setPosts: (next) => {
      posts = next;
    },
    setPlan: (next) => {
      plan = next;
    },
    notify: () => {
      for (const listener of [...listeners]) listener();
    },
  };
};

test("compact widget registers 0 setInterval timers and relies purely on watch()", async (t) => {
  const originalSetInterval = globalThis.setInterval;
  let intervalCalls = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervalCalls += 1;
    return originalSetInterval(...args);
  }) as typeof setInterval;
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
  });

  const fake = fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = deferredTui();
  const compact = new SwarmPanel(fake.source, { compact: true, tui: tui.tui });
  await compact.refresh();
  const overlay = new SwarmPanel(fake.source, { compact: false, tui: tui.tui });
  await overlay.refresh();
  compact.dispose();
  overlay.dispose();

  assert.equal(intervalCalls, 0);
});

test("compact refresh skips plan IO while overlay reads it", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  const planFile = path.join(base, "plan.json");
  await writeFile(planFile, JSON.stringify({ goal: { title: "G" }, threads: [], tasks: {} }));
  const fake = fakeSource({
    members: [member("coordinator"), member("w1")],
    planFile,
  });
  const compact = new SwarmPanel(fake.source, { compact: true, tui: deferredTui().tui });
  await compact.refresh();
  const compactLines = [...compact.render(80)];
  compact.dispose();

  assert.equal(fake.planCalls(), 0);
  assert.deepEqual(compactLines, ["swarm · Demo · 0 working · 1 waiting · #7"]);

  const overlay = new SwarmPanel(fake.source, { compact: false, tui: deferredTui().tui });
  await overlay.refresh();
  const overlayLines = [...overlay.render(80)];
  overlay.dispose();

  assert.equal(fake.planCalls(), 1);
  assert.ok(overlayLines.includes("Goal: G"), overlayLines.join("\n"));
});

test("a change signal refreshes and redraws once, and disposal ends it", async () => {
  const fake = fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, { compact: true, tui: tui.tui });
  await panel.refresh();
  assert.equal(fake.listeners.size, 1);

  fake.setPosts([post(8, "newer")]);
  const rendered = tui.next();
  fake.notify();
  await rendered;

  assert.equal(tui.count(), 1);
  assert.ok([...panel.render(80)].join("\n").includes("#8"));

  panel.dispose();
  assert.equal(fake.listeners.size, 0);
  fake.setPosts([post(9, "latest")]);
  fake.notify();
  assert.equal(tui.count(), 1);
  assert.ok([...panel.render(80)].join("\n").includes("#8"));
});

test("r reads the plan again and redraws without a polling interval", async () => {
  const fake = fakeSource({ members: [member("coordinator"), member("w1")] });
  fake.setPlan(null);
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, { compact: false, tui: tui.tui });
  await panel.refresh();
  assert.equal(fake.planCalls(), 1);

  fake.setPlan({ goal: { title: "New", line: "" }, threads: [], tasks: {} });
  const rendered = tui.next();
  panel.handleInput("r");
  await rendered;

  assert.equal(fake.planCalls(), 2);
  assert.equal(tui.count(), 1);
  assert.ok([...panel.render(100)].join("\n").includes("Goal: New"));
  panel.dispose();
});

test("the overlay clips every line to the given width with balanced hyperlinks", async () => {
  const fake = fakeSource({ members: [member("coordinator"), member("w1"), member("w2")] });
  const long = `Screenshot: /tmp/${"a".repeat(120)}.png | caption ${"b".repeat(120)}`;
  fake.setPosts([post(7, long), post(8, "plain body that runs past the width too ".repeat(4))]);
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: deferredTui().tui,
    hyperlinks: true,
  });
  await panel.refresh();

  const lines = panel.render(40);
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 40, `${visibleWidth(line)} columns in ${JSON.stringify(line)}`);
  }
  const linked = lines.find((line) => line.includes("\u001b]8;;file://"));
  assert.ok(linked !== undefined, lines.join("\n"));
  assert.equal(
    linked.split("\u001b]8;;file://").length - 1,
    linked.split("\u001b]8;;\u001b\\").length - 1,
    linked,
  );
  panel.dispose();
});

test("a viewport taller content scrolls with pageUp and pageDown and clamps at both ends", async () => {
  const fake = fakeSource({ members: [member("coordinator"), member("w1")] });
  fake.setPosts(
    Array.from({ length: 12 }, (_, index) =>
      post(index + 1, `body-${index + 1}\nmore-${index + 1}`),
    ),
  );
  const tui = { ...deferredTui().tui, terminal: { rows: 10 } };
  const panel = new SwarmPanel(fake.source, { compact: false, tui });
  await panel.refresh();

  const top = [...panel.render(80)];
  assert.ok(top.length <= 10, `${top.length} lines`);
  assert.ok(
    top.some((line) => line.includes("body-7")),
    top.join("\n"),
  );
  assert.ok(
    top.some((line) => line.includes("PgUp/PgDn")),
    top.join("\n"),
  );

  panel.handleInput("\x1b[6~");
  const down = [...panel.render(80)];
  assert.ok(down.length <= 10, `${down.length} lines`);
  assert.notDeepEqual(down, top);
  assert.equal(
    down.some((line) => line.startsWith("Swarm:")),
    false,
    down.join("\n"),
  );

  panel.handleInput("\x1b[5~");
  assert.deepEqual([...panel.render(80)], top);

  for (let page = 0; page < 20; page += 1) panel.handleInput("\x1b[6~");
  const last = [...panel.render(80)];
  assert.ok(
    last.some((line) => line.includes("more-12")),
    last.join("\n"),
  );

  panel.dispose();
});

test("a filled overlay draws exactly the terminal's rows", async () => {
  const fake = fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = { ...deferredTui().tui, terminal: { rows: 12 } };
  const panel = new SwarmPanel(fake.source, { compact: false, fill: true, tui });
  await panel.refresh();

  const lines = [...panel.render(80)];
  assert.equal(lines.length, 12, lines.join("\n"));
  assert.ok(lines[0]?.includes("Swarm: Demo"), lines.join("\n"));
  assert.ok(lines.at(-1) === "", JSON.stringify(lines.at(-1)));
  panel.dispose();
});

test("the overlay hides the swarm banner by default and shows it on request only when the viewport is wide and tall enough", async () => {
  const fake = fakeSource({ members: [member("coordinator"), member("w1")] });

  const byDefault = openPanel(fake, BANNER_MIN_ROWS);
  await byDefault.panel.refresh();
  const defaultLines = rendered(byDefault.panel, BANNER_MIN_WIDTH);
  assert.ok(defaultLines[0]?.startsWith("Swarm: Demo"), defaultLines[0]);
  byDefault.panel.dispose();

  const tall = openPanel(fake, BANNER_MIN_ROWS, { banner: true });
  await tall.panel.refresh();
  const wideLines = rendered(tall.panel, BANNER_MIN_WIDTH);
  assert.equal(wideLines[0], SWARM_BANNER[0]);
  assert.ok(wideLines[6]?.includes("Swarm: Demo"), wideLines[6]);

  const narrowLines = rendered(tall.panel, BANNER_MIN_WIDTH - 1);
  assert.ok(narrowLines[0]?.startsWith("Swarm: Demo"), narrowLines[0]);
  tall.panel.dispose();

  const short = openPanel(fake, BANNER_MIN_ROWS - 1, { banner: true });
  await short.panel.refresh();
  const shortLines = rendered(short.panel, BANNER_MIN_WIDTH);
  assert.ok(shortLines[0]?.startsWith("Swarm: Demo"), shortLines[0]);
  short.panel.dispose();
});

test("plan.json is read only when its mtime and size move", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-plan-"));
  const planFile = path.join(base, "plan.json");
  await writeFile(planFile, JSON.stringify({ goal: { title: "First" }, threads: [], tasks: {} }));
  const fake = fakeSource({ members: [member("coordinator"), member("w1")], planFile });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, { compact: false, tui: tui.tui });

  await panel.refresh();
  assert.equal(fake.planCalls(), 1);
  assert.ok([...panel.render(80)].join("\n").includes("Goal: First"));

  await panel.refresh();
  assert.equal(fake.planCalls(), 1);

  await writeFile(
    planFile,
    JSON.stringify({ goal: { title: "Second", line: "" }, threads: [], tasks: {} }),
  );
  await panel.refresh();
  assert.equal(fake.planCalls(), 2);
  const moved = [...panel.render(80)].join("\n");
  assert.ok(moved.includes("Goal: Second"), moved);
  assert.equal(moved.includes("Goal: First"), false, moved);

  const redrawn = tui.next();
  panel.handleInput("r");
  await redrawn;
  assert.equal(fake.planCalls(), 3);

  await rm(planFile);
  await panel.refresh();
  assert.equal(fake.planCalls(), 4);
  assert.equal([...panel.render(80)].join("\n").includes("Goal:"), false);
  panel.dispose();
});

test("CSI-u / Kitty r key triggers panel refresh", async () => {
  const fake = fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, { compact: false, tui: tui.tui });
  await panel.refresh();
  assert.equal(fake.planCalls(), 1);

  const kittyPlain = tui.next();
  panel.handleInput("\x1b[114u");
  await kittyPlain;
  assert.equal(fake.planCalls(), 2);

  const kittyModified = tui.next();
  panel.handleInput("\x1b[114;1u");
  await kittyModified;
  assert.equal(fake.planCalls(), 3);

  panel.dispose();
});

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const PAGE_UP = "\x1b[5~";
const ENTER = "\r";
const ESC = "\x1b";
const OVERVIEW_KEYBAR = "↑↓ select · enter transcript · r refresh · esc close";

const selectedRow = (lines: readonly string[]): string | undefined => {
  const marked = lines.filter((line) => line.startsWith("▸ "));
  assert.ok(marked.length <= 1, `more than one selected row: ${marked.join(" | ")}`);
  return marked[0]?.match(/^▸ \S+ (\S+)/)?.[1];
};

const openPanel = (
  fake: FakeSource,
  rows: number,
  extra: Partial<ConstructorParameters<typeof SwarmPanel>[1]> = {},
) => {
  ensureTheme();
  const tui = fakeTui(rows);
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui,
    paint: PLAIN,
    keybindings: expandKeys,
    settings: settingsDefaults,
    ...extra,
  });
  return { panel, tui };
};

const rendered = (panel: SwarmPanel, width = 100): string[] => strip(panel.render(width));

test("selection follows draw order across outcome groups, skips the coordinator and spawning members, and subscribes to nothing", async () => {
  const transcripts = fakeTranscripts([
    transcriptMember("coordinator"),
    transcriptMember("w1"),
    transcriptMember("w2", { state: "spawning" }),
    transcriptMember("w3", { state: "working" }),
    transcriptMember("w4", { state: "stopped" }),
  ]);
  const fake = fakeSource({
    members: [],
    transcripts,
    plan: {
      goal: null,
      threads: [
        { title: "B", goal: "", tasks: ["w3", "w2"] },
        { title: "A", goal: "", tasks: ["w4"] },
      ],
      tasks: {},
    } as unknown as PlanView,
  });
  const { panel } = openPanel(fake, 40);
  await panel.refresh();

  const seen: (string | undefined)[] = [];
  const check = (): void => {
    const lines = rendered(panel);
    seen.push(selectedRow(lines));
    assert.equal(lines.at(-1), OVERVIEW_KEYBAR);
    for (const name of ["coordinator", "w2"]) {
      const row = lines.find((line) => line.includes(` ${name} `));
      assert.ok(row?.startsWith("  "), `${name} row: ${row}`);
    }
  };
  check();
  for (const key of [DOWN, DOWN, DOWN, UP]) {
    panel.handleInput(key);
    check();
  }
  assert.deepEqual(seen, ["w3", "w4", "w1", "w1", "w4"]);
  assert.equal(transcripts.transcriptCalls(), 0);
  assert.equal(transcripts.observeCalls(), 0);
  panel.dispose();
});

test("a flat roster scrolls the selection into view, PgUp leaves it off-screen, and the next down brings it back", async () => {
  const names = Array.from({ length: 30 }, (_, index) => `w${index + 1}`);
  const fake = fakeSource({
    members: [transcriptMember("coordinator"), ...names.map((n) => transcriptMember(n))],
  });
  const { panel } = openPanel(fake, 10);
  await panel.refresh();
  for (let step = 0; step < 12; step += 1) panel.handleInput(DOWN);
  const atW13 = rendered(panel);
  assert.equal(selectedRow(atW13), "w13");
  assert.ok(atW13.some((line) => line.includes(" w13 ")));

  panel.handleInput(PAGE_UP);
  panel.handleInput(PAGE_UP);
  const paged = rendered(panel);
  assert.notDeepEqual(paged, atW13);
  assert.ok(!paged.some((line) => line.includes(" w13 ")));
  assert.ok(!paged.some((line) => line.startsWith("▸ ")));

  panel.handleInput(DOWN);
  const back = rendered(panel);
  assert.equal(selectedRow(back), "w14");
  assert.ok(back.some((line) => line.includes(" w14 ")));
  panel.dispose();
});

const wheelEvent = (wheelDelta: number) => ({
  type: "wheel" as const,
  button: "none" as const,
  x: 0,
  y: 0,
  screenX: 0,
  screenY: 0,
  width: 100,
  height: 10,
  shift: false,
  alt: false,
  ctrl: false,
  wheelDelta,
});

test("the mouse wheel scrolls the overview, clamps at both ends, and reaches the open transcript", async () => {
  const names = Array.from({ length: 30 }, (_, index) => `w${index + 1}`);
  const members = [transcriptMember("coordinator"), ...names.map((n) => transcriptMember(n))];
  const transcripts = fakeTranscripts(members);
  transcripts.setLive(
    "w1",
    snapshot(
      "s1",
      Array.from({ length: 40 }, (_, i) => user(`m${i}`)),
    ),
  );
  const fake = fakeSource({ members: [], transcripts });
  const { panel } = openPanel(fake, 10);
  await panel.refresh();
  const top = rendered(panel);

  assert.deepEqual(panel.handleMouse(wheelEvent(-5)), { handled: true });
  assert.deepEqual(rendered(panel), top);
  panel.handleMouse(wheelEvent(3));
  const wheeled = rendered(panel);
  assert.notDeepEqual(wheeled, top);
  panel.handleMouse(wheelEvent(1000));
  const bottom = rendered(panel);
  panel.handleMouse(wheelEvent(-1));
  assert.notDeepEqual(rendered(panel), bottom);
  panel.handleMouse(wheelEvent(-1000));
  assert.deepEqual(rendered(panel), top);

  panel.handleInput(ENTER);
  const opened = rendered(panel);
  assert.ok(opened[0].startsWith("w1 · "), opened[0]);
  assert.deepEqual(panel.handleMouse(wheelEvent(-3)), { handled: true });
  assert.notDeepEqual(rendered(panel), opened);
  panel.dispose();
});

test("the compact widget leaves the mouse wheel to Pi", async () => {
  const fake = fakeSource({ members: [transcriptMember("coordinator"), transcriptMember("w1")] });
  const { panel } = openPanel(fake, 10, { compact: true });
  await panel.refresh();
  assert.equal(panel.handleMouse(wheelEvent(-3)), undefined);
  panel.dispose();
});

test("a selected member that becomes unselectable hands the selection to the first selectable row", async () => {
  const transcripts = fakeTranscripts([
    transcriptMember("coordinator"),
    transcriptMember("w1"),
    transcriptMember("w2"),
    transcriptMember("w3"),
  ]);
  const fake = fakeSource({ members: [], transcripts });
  const { panel, tui } = openPanel(fake, 40);
  await panel.refresh();
  panel.handleInput(DOWN);
  panel.handleInput(DOWN);
  assert.equal(selectedRow(rendered(panel)), "w3");

  transcripts.setMember(transcriptMember("w3", { state: "spawning" }));
  const refreshed = tui.next();
  fake.notify();
  await refreshed;
  const lines = rendered(panel);
  assert.equal(selectedRow(lines), "w1");
  assert.ok(lines.find((line) => line.includes(" w3 "))?.startsWith("  "));
  panel.dispose();
});

test("Enter opens the selected member's transcript, Esc returns to the overview, and a second Esc closes", async () => {
  const transcripts = fakeTranscripts([
    transcriptMember("coordinator"),
    transcriptMember("w1"),
    transcriptMember("w2"),
  ]);
  transcripts.setLive("w1", snapshot("s1", [user("hello w1")]));
  transcripts.setLive("w2", snapshot("s2", [user("hello w2")]));
  const fake = fakeSource({ members: [], transcripts });
  const done: unknown[] = [];
  const { panel } = openPanel(fake, 24, { done: (result) => done.push(result) });
  await panel.refresh();
  panel.handleInput(DOWN);
  panel.handleInput(ENTER);
  const opened = rendered(panel);
  assert.ok(opened[0].startsWith("w2 · "), opened[0]);
  assert.ok(opened.some((line) => line.includes("hello w2")));
  assert.ok(!opened.some((line) => line.includes("hello w1")));

  panel.handleInput(ESC);
  assert.equal(selectedRow(rendered(panel)), "w2");
  assert.equal(done.length, 0);
  panel.handleInput(ESC);
  assert.deepEqual(done, [undefined]);
  panel.dispose();
});

test("a stopped member with a missing, absent, or unreadable session file shows its reason under a from-file header", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cases: [string | null, (line: string) => boolean][] = [
    ["/nonexistent/s.jsonl", (line) => line === "no transcript (session file removed)"],
    [null, (line) => line === "no transcript (no session file)"],
    [base, (line) => line.startsWith("no transcript (could not read session file: ")],
  ];
  for (const [file, matches] of cases) {
    const transcripts = fakeTranscripts([
      transcriptMember("coordinator"),
      transcriptMember("w1", { state: "stopped", sessionFile: file }),
    ]);
    const fake = fakeSource({ members: [], transcripts });
    const { panel } = openPanel(fake, 24);
    await panel.refresh();
    panel.handleInput(ENTER);
    await panel.settled();
    const lines = rendered(panel);
    assert.ok(lines[0].endsWith("from file"), lines[0]);
    assert.ok(
      lines.some((line) => matches(line.trim())),
      lines.join("\n"),
    );
    panel.dispose();
  }
});

test("killing the worker while its transcript is open switches to its file, and a revival re-attaches", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
  const saved = SessionManager.create(base, base);
  saved.appendMessage({ role: "user", content: "#1 coordinator: go", timestamp: Date.now() });
  saved.appendMessage(fauxAssistantMessage("final words"));
  const file = saved.getSessionFile();

  const transcripts = fakeTranscripts([transcriptMember("coordinator"), transcriptMember("w1")]);
  transcripts.setLive("w1", snapshot("s1", [user("#1 coordinator: go")]));
  const fake = fakeSource({ members: [], transcripts });
  const { panel } = openPanel(fake, 24);
  await panel.refresh();
  panel.handleInput(ENTER);
  assert.ok(rendered(panel)[0].endsWith("live"));

  transcripts.setLive("w1", undefined);
  transcripts.setMember(transcriptMember("w1", { state: "killed", status: "killed" }));
  transcripts.setFile("w1", file);
  fake.notify();
  await panel.settled();
  const killed = rendered(panel);
  assert.ok(killed[0].includes("killed") && killed[0].endsWith("from file"), killed[0]);
  assert.ok(killed.some((line) => line.includes("final words")));
  assert.equal(transcripts.unsubscribeCalls(), 1);
  assert.equal(transcripts.active(), 0);

  transcripts.setMember(transcriptMember("w1"));
  transcripts.setLive(
    "w1",
    snapshot("s2", [
      user("#1 coordinator: go"),
      { ...(fauxAssistantMessage("final words") as object) } as never,
      user("#9 coordinator: again"),
    ]),
  );
  fake.notify();
  const revived = rendered(panel);
  assert.ok(revived[0].endsWith("live"), revived[0]);
  assert.equal(transcripts.observeCalls(), 2);
  assert.equal(transcripts.active(), 1);
  assert.ok(revived.some((line) => line.includes("again")));

  const back = fauxAssistantMessage("back");
  transcripts.emit("w1", { type: "message_start", message: back });
  transcripts.emit("w1", { type: "message_end", message: back });
  assert.ok(rendered(panel).some((line) => line.includes("back")));
  panel.dispose();
  assert.equal(transcripts.active(), 0);
});

test("subscriptions exist only while a transcript is open", async () => {
  const transcripts = fakeTranscripts([transcriptMember("coordinator"), transcriptMember("w1")]);
  transcripts.setLive("w1", snapshot("s1", [user("hi")]));
  const fake = fakeSource({ members: [], transcripts });
  const { panel } = openPanel(fake, 24);
  await panel.refresh();
  rendered(panel);
  panel.handleInput(DOWN);
  panel.handleInput(UP);
  assert.equal(transcripts.observeCalls(), 0);
  panel.handleInput(ENTER);
  assert.equal(transcripts.active(), 1);
  panel.handleInput(ESC);
  assert.equal(transcripts.active(), 0);
  panel.handleInput(ENTER);
  assert.equal(transcripts.active(), 1);
  panel.dispose();
  assert.equal(transcripts.active(), 0);
  assert.equal(transcripts.observeCalls(), 2);
});

test("a parseable session file with malformed entries shows a could-not-read reason instead of throwing", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const header = {
    type: "session",
    version: 3,
    id: "s",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: base,
  };
  const entry = (id: string, parentId: string | null, message: unknown) => ({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message,
  });
  const bad: [string, unknown][] = [
    ["assistant", { role: "assistant", content: "oops", timestamp: 1 }],
    ["custom", { role: "custom", customType: "x", display: true, timestamp: 1 }],
  ];
  for (const [label, message] of bad) {
    const file = path.join(base, `${label}.jsonl`);
    const lines = [header, entry("a1", null, message)].map((line) => JSON.stringify(line));
    await writeFile(file, `${lines.join("\n")}\n`);
    const transcripts = fakeTranscripts([
      transcriptMember("coordinator"),
      transcriptMember("w1", { state: "stopped", sessionFile: file }),
    ]);
    const { panel } = openPanel(fakeSource({ members: [], transcripts }), 24);
    await panel.refresh();
    panel.handleInput(ENTER);
    await panel.settled();
    const rows = rendered(panel);
    assert.ok(
      rows.some((line) => line.trim().startsWith("no transcript (could not read session file: ")),
      `${label}: ${rows.join("\n")}`,
    );
    panel.dispose();
  }
});
