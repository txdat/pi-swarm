import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import type { BoardPost } from "../../src/board/board-store.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import type { LiveTranscript } from "../../src/runtime/worker-runtime.ts";
import { POINTER } from "../../src/ui/marks.ts";
import type { SwarmPanelSource, SwarmTranscript } from "../../src/ui/overview.ts";
import { SwarmPanel } from "../../src/ui/panel.ts";
import { type PlanView, readPlan } from "../../src/ui/plan.ts";

/** A host TUI whose redraws resolve one deferred promise each, so a test awaits the panel's work. */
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
  role: name === "coordinator" ? "coordinator" : "worker",
  state: "waiting",
  model: "faux/faux-1",
  channels: ["main"],
  spawner: name === "coordinator" ? null : "coordinator",
  depth: name === "coordinator" ? 0 : 1,
  sessionFile: null,
  workspaceRecord: null,
  parkedOn: null,
  ...overrides,
});

const post = (seq: number, text: string): BoardPost => ({
  seq,
  ts: "2025-01-01T00:00:00.000Z",
  member: "w1",
  channel: "main",
  text,
  mentions: [],
});

const sessionFileWithMany = async (texts: readonly string[]): Promise<string> => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  const cwd = path.join(base, "repo");
  await mkdir(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, path.join(base, "sessions"));
  for (const text of texts) {
    manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  }
  const file = manager.getSessionFile();
  if (file === undefined) throw new Error("the fixture session has no file");
  return file;
};

const sessionFileWith = async (text: string): Promise<string> => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  const cwd = path.join(base, "repo");
  await mkdir(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, path.join(base, "sessions"));
  manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  const file = manager.getSessionFile();
  if (file === undefined) throw new Error("the fixture session has no file");
  return file;
};

interface FakeSource {
  /** Passed to the panel as a variable, so fields the seam does not declare yet still compile. */
  readonly source: SwarmPanelSource;
  planCalls: () => number;
  transcriptCalls: () => number;
  listeners: Set<() => void>;
  setPosts: (posts: readonly BoardPost[]) => void;
  setPlan: (plan: PlanView | null) => void;
  notify: () => void;
}

/**
 * A live session the panel reads as one member's transcript. Its `getEntries()` calls are counted,
 * so a test can tell a tick that re-read the conversation from one that kept the lines it had.
 */
interface LiveFixture {
  entries: LiveTranscript;
  append: (role: "user" | "assistant", text: string) => void;
  reads: () => number;
}

const liveFixture = (): LiveFixture => {
  const manager = SessionManager.inMemory("/work");
  let reads = 0;
  return {
    entries: {
      getSessionId: () => manager.getSessionId(),
      getEntryCount: () => manager.getEntryCount(),
      getEntries: () => {
        reads += 1;
        return manager.getEntries();
      },
    },
    append: (role, text) => {
      manager.appendMessage(
        role === "user"
          ? { role: "user", content: text, timestamp: Date.now() }
          : fauxAssistantMessage(text),
      );
    },
    reads: () => reads,
  };
};

const fakeSource = async (options: {
  members: readonly RosterMember[];
  transcript?: string;
  /** Several messages, when a test needs more than the preview's three-line tail. */
  transcripts?: readonly string[];
  /** Answers the transcript seam per member instead of the file fixtures above. */
  transcriptFor?: (name: string) => SwarmTranscript | undefined;
  /** A real `plan.json`, when a test needs the panel to gate on its `mtimeMs:size`. */
  planFile?: string;
  plan?: PlanView | null;
}): Promise<FakeSource> => {
  let posts: readonly BoardPost[] = [post(7, "hello")];
  let plan: PlanView | null = options.plan ?? {
    goal: { title: "G", line: "" },
    threads: [],
    tasks: {},
  };
  let planCalls = 0;
  let transcriptCalls = 0;
  const listeners = new Set<() => void>();
  const transcriptFile =
    options.transcripts !== undefined
      ? await sessionFileWithMany(options.transcripts)
      : options.transcript === undefined
        ? undefined
        : await sessionFileWith(options.transcript);
  const source = {
    title: () => "Demo",
    members: () => options.members,
    posts: (limit: number) => posts.slice(-limit),
    plan: async (): Promise<PlanView | null> => {
      planCalls += 1;
      return options.planFile === undefined ? plan : readPlan(options.planFile);
    },
    planFile: options.planFile ?? "/nonexistent/plan.json",
    transcript: (name: string): SwarmTranscript | undefined => {
      transcriptCalls += 1;
      if (options.transcriptFor !== undefined) return options.transcriptFor(name);
      return name === "w1" && transcriptFile !== undefined
        ? { kind: "file", file: transcriptFile }
        : undefined;
    },
    watch: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    baseDir: "/work",
  };
  return {
    source,
    planCalls: () => planCalls,
    transcriptCalls: () => transcriptCalls,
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

test("a compact refresh skips plan and transcript IO while the overlay reads both", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  const planFile = path.join(base, "plan.json");
  await writeFile(planFile, JSON.stringify({ goal: { title: "G" }, threads: [], tasks: {} }));
  const live = liveFixture();
  live.append("user", "hi there");
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1")],
    transcriptFor: (name) => (name === "w1" ? { kind: "live", entries: live.entries } : undefined),
    planFile,
  });
  const compactTui = deferredTui();
  const compact = new SwarmPanel(fake.source, {
    compact: true,
    tui: compactTui.tui,
    intervalMs: 2_000_000,
  });
  await compact.refresh();
  const compactLines = [...compact.render(80)];
  compact.dispose();

  assert.equal(fake.planCalls(), 0);
  assert.equal(fake.transcriptCalls(), 0);
  assert.deepEqual(compactLines, ["swarm · Demo · 0 working · 1 waiting · #7"]);

  const overlayTui = deferredTui();
  const overlay = new SwarmPanel(fake.source, {
    compact: false,
    tui: overlayTui.tui,
    intervalMs: 2_000_000,
  });
  await overlay.refresh();
  const overlayLines = [...overlay.render(80)];
  overlay.dispose();

  assert.equal(fake.planCalls(), 1);
  assert.ok(fake.transcriptCalls() >= 1);
  const text = overlayLines.join("\n");
  assert.ok(overlayLines.includes("Goal: G"), text);
  assert.ok(text.includes("Preview: w1"), text);
  assert.ok(text.includes("  user: hi there"), text);
});

test("a change signal refreshes and redraws once, and disposal ends it", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: true,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });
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

test("k arms a confirmation that y confirms and any other key cancels", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = deferredTui();
  const kills: string[] = [];
  const options = {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
    onKill: async (name: string) => {
      kills.push(name);
      return `killed ${name}`;
    },
  };
  const panel = new SwarmPanel(fake.source, options);
  await panel.refresh();

  panel.handleInput("k");
  const asked = [...panel.render(100)].join("\n");
  assert.ok(asked.includes("Kill w1?"), asked);
  assert.deepEqual(kills, []);

  panel.handleInput("x");
  const cancelled = [...panel.render(100)].join("\n");
  assert.equal(cancelled.includes("Kill w1?"), false, cancelled);
  assert.deepEqual(kills, []);

  panel.handleInput("k");
  const rendered = tui.next();
  panel.handleInput("y");
  await rendered;
  const killed = [...panel.render(100)].join("\n");
  assert.deepEqual(kills, ["w1"]);
  assert.ok(killed.includes("killed w1"), killed);
  panel.dispose();
});

test("k without a worker to kill changes nothing", async () => {
  const fake = await fakeSource({ members: [member("coordinator", { state: "working" })] });
  const tui = deferredTui();
  const kills: string[] = [];
  const options = {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
    onKill: async (name: string) => {
      kills.push(name);
      return `killed ${name}`;
    },
  };
  const panel = new SwarmPanel(fake.source, options);
  await panel.refresh();

  panel.handleInput("k");
  const lines = [...panel.render(100)].join("\n");
  assert.deepEqual(kills, []);
  assert.ok(lines.includes("no worker to kill"), lines);
  assert.equal(lines.includes("Kill "), false, lines);
  panel.dispose();
});

test("r reads the plan again and redraws without the interval", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  fake.setPlan(null);
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });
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

test("a rejected kill becomes a notice and the overlay keeps working", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = deferredTui();
  const options = {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
    onKill: async (): Promise<string> => {
      throw new Error("worker is gone");
    },
  };
  const panel = new SwarmPanel(fake.source, options);
  await panel.refresh();

  panel.handleInput("k");
  const failed = tui.next();
  panel.handleInput("y");
  await failed;
  const lines = [...panel.render(100)].join("\n");
  assert.ok(lines.includes("kill failed: worker is gone"), lines);
  assert.ok(lines.includes("w1"), lines);

  const calls = fake.planCalls();
  const before = tui.count();
  const rendered = tui.next();
  panel.handleInput("r");
  await rendered;
  assert.ok(tui.count() > before);
  assert.ok(fake.planCalls() > calls);
  panel.dispose();
});

test("the overlay marks the selected member and clips every line to the given width", async () => {
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1"), member("w2")],
    transcript: "a transcript line that is much longer than the narrow terminal can show",
  });
  const long = `Screenshot: /tmp/${"a".repeat(120)}.png | caption ${"b".repeat(120)}`;
  fake.setPosts([post(7, long), post(8, "plain body that runs past the width too ".repeat(4))]);
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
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
  assert.ok(
    lines.some((line) => line.startsWith(`${POINTER} ⏸️ w1`)),
    lines.join("\n"),
  );
  assert.ok(
    lines.some((line) => line.startsWith("  ⏸️ w2")),
    lines.join("\n"),
  );
  panel.dispose();
});

test("a viewport taller content scrolls with pageUp and pageDown and clamps at both ends", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  fake.setPosts(
    Array.from({ length: 12 }, (_, index) =>
      post(index + 1, `body-${index + 1}\nmore-${index + 1}`),
    ),
  );
  const tui = { ...deferredTui().tui, terminal: { rows: 10 } };
  const panel = new SwarmPanel(fake.source, { compact: false, tui, intervalMs: 2_000_000 });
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
  // The header scrolls away, so the viewport really moved rather than re-clamping in place.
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

test("the kill prompt and a notice stay visible inside a short viewport", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  fake.setPosts(Array.from({ length: 10 }, (_, index) => post(index + 1, `body-${index + 1}`)));
  const deferred = deferredTui();
  const tui = { ...deferred.tui, terminal: { rows: 6 } };
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui,
    intervalMs: 2_000_000,
    onKill: async (name: string) => `killed ${name}`,
  });
  await panel.refresh();

  panel.handleInput("k");
  const armed = [...panel.render(80)];
  assert.ok(armed.length <= 6, `${armed.length} lines`);
  assert.ok(
    armed.some((line) => line.includes("Kill w1?")),
    armed.join("\n"),
  );

  const rendered = deferred.next();
  panel.handleInput("y");
  await rendered;
  const killed = [...panel.render(80)];
  assert.ok(killed.length <= 6, `${killed.length} lines`);
  assert.ok(
    killed.some((line) => line.includes("killed w1")),
    killed.join("\n"),
  );
  panel.dispose();
});

test("a two-row viewport keeps the kill prompt on screen", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  fake.setPosts([post(1, "body-1"), post(2, "body-2"), post(3, "body-3")]);
  const deferred = deferredTui();
  const tui = { ...deferred.tui, terminal: { rows: 2 } };
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui,
    intervalMs: 2_000_000,
    onKill: async (name: string) => `killed ${name}`,
  });
  await panel.refresh();

  panel.handleInput("k");
  const lines = [...panel.render(80)];
  assert.ok(lines.length <= 2, `${lines.length} lines: ${lines.join(" | ")}`);
  assert.ok(
    lines.some((line) => line.includes("Kill w1?")),
    lines.join("\n"),
  );
  panel.dispose();
});

test("a filled overlay draws exactly the terminal's rows", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")] });
  const tui = { ...deferredTui().tui, terminal: { rows: 12 } };
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    fill: true,
    tui,
    intervalMs: 2_000_000,
  });
  await panel.refresh();

  const lines = [...panel.render(80)];
  assert.equal(lines.length, 12, lines.join("\n"));
  assert.ok(lines[0]?.includes("Swarm: Demo"), lines.join("\n"));
  assert.ok(lines.at(-1) === "", JSON.stringify(lines.at(-1)));
  panel.dispose();
});

test("enter opens the selected worker's whole transcript and escape goes back", async () => {
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1")],
    transcripts: ["m1", "m2", "m3", "m4", "m5"],
  });
  const deferred = deferredTui();
  const tui = { ...deferred.tui, terminal: { rows: 12 } };
  const doneCalls: unknown[] = [];
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui,
    intervalMs: 2_000_000,
    done: (result) => doneCalls.push(result),
  });
  await panel.refresh();

  const overview = [...panel.render(80)].join("\n");
  assert.ok(overview.includes("m5"), overview);
  assert.equal(overview.includes("m1"), false, overview);
  assert.ok(overview.includes("Preview: w1"), overview);

  const opened = deferred.next();
  panel.handleInput("\r");
  await opened;
  const full = [...panel.render(80)].join("\n");
  assert.ok(full.includes("Transcript: w1"), full);
  for (const text of ["m1", "m2", "m3", "m4", "m5"]) {
    assert.ok(full.includes(text), `${text} missing\n${full}`);
  }
  assert.ok(full.includes("esc back"), full);
  assert.deepEqual(doneCalls, []);

  panel.handleInput("\u001b");
  const back = [...panel.render(80)].join("\n");
  assert.equal(back.includes("Transcript:"), false, back);
  assert.ok(back.includes("Preview: w1"), back);
  assert.deepEqual(doneCalls, []);
  panel.dispose();
});

test("a transcript opens on the newest message and a scroll key keeps the view still", async () => {
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1")],
    transcripts: Array.from({ length: 20 }, (_, index) => `m${index + 1}`),
  });
  const deferred = deferredTui();
  const tui = { ...deferred.tui, terminal: { rows: 8 } };
  const panel = new SwarmPanel(fake.source, { compact: false, tui, intervalMs: 2_000_000 });
  await panel.refresh();

  const opened = deferred.next();
  panel.handleInput("\r");
  await opened;
  const bottom = [...panel.render(80)];
  assert.ok(
    bottom.some((line) => line.trim().startsWith("user: m20")),
    bottom.join("\n"),
  );
  assert.ok(
    bottom.some((line) => line.includes("lines ")),
    bottom.join("\n"),
  );

  // Up stops the transcript from chasing the newest message and moves the window one line up.
  panel.handleInput("\u001b[A");
  const moved = [...panel.render(80)];
  assert.notDeepEqual(moved, bottom);
  assert.equal(
    moved.some((line) => line.trim().startsWith("user: m20")),
    false,
    moved.join("\n"),
  );
  assert.ok(
    moved.some((line) => line.trim().startsWith("user: m19")),
    moved.join("\n"),
  );
  for (let line = 0; line < 40; line += 1) panel.handleInput("\u001b[A");
  const top = [...panel.render(80)];
  assert.ok(
    top.some((line) => line.trim().startsWith("user: m1")),
    top.join("\n"),
  );
  assert.equal(
    top.some((line) => line.includes("m20")),
    false,
    top.join("\n"),
  );
  panel.dispose();
});

test("enter on a member with no session file says so instead of opening an empty view", async () => {
  const fake = await fakeSource({ members: [member("coordinator"), member("w2")] });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });
  await panel.refresh();

  panel.handleInput("\r");
  const lines = [...panel.render(80)];
  assert.ok(
    lines.some((line) => line.includes("no transcript for w2")),
    lines.join("\n"),
  );
  assert.equal(
    lines.some((line) => line.includes("Transcript:")),
    false,
    lines.join("\n"),
  );
  panel.dispose();
});

test("a live member draws from its session in memory without reading a file", async () => {
  const live = liveFixture();
  live.append("user", "work");
  live.append("assistant", "acknowledged");
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1")],
    transcriptFor: (name) => (name === "w1" ? { kind: "live", entries: live.entries } : undefined),
  });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });
  await panel.refresh();
  const first = [...panel.render(80)];
  const firstText = first.join("\n");
  assert.ok(firstText.includes("Preview: w1"), firstText);
  assert.ok(firstText.includes("  user: work"), firstText);
  assert.ok(firstText.includes("  assistant: acknowledged"), firstText);

  await panel.refresh();
  assert.deepEqual([...panel.render(80)], first);
  assert.equal(live.reads(), 1);

  live.append("user", "more");
  await panel.refresh();
  const third = [...panel.render(80)].join("\n");
  assert.ok(third.includes("  user: more"), third);
  assert.equal(live.reads(), 2);
  panel.dispose();
});

test("plan.json is read only when its mtime and size move", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-plan-"));
  const planFile = path.join(base, "plan.json");
  await writeFile(planFile, JSON.stringify({ goal: { title: "First" }, threads: [], tasks: {} }));
  const fake = await fakeSource({ members: [member("coordinator"), member("w1")], planFile });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });

  await panel.refresh();
  assert.equal(fake.planCalls(), 1);
  const first = [...panel.render(80)].join("\n");
  assert.ok(first.includes("Goal: First"), first);

  await panel.refresh();
  assert.equal(fake.planCalls(), 1);
  const unchanged = [...panel.render(80)].join("\n");
  assert.ok(unchanged.includes("Goal: First"), unchanged);

  // A different size is what moves the key, whatever the file's own timestamp resolution is.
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
  const rewritten = [...panel.render(80)].join("\n");
  assert.ok(rewritten.includes("Goal: Second"), rewritten);

  await rm(planFile);
  await panel.refresh();
  assert.equal(fake.planCalls(), 4);
  const removed = [...panel.render(80)].join("\n");
  assert.equal(removed.includes("Goal:"), false, removed);
  panel.dispose();
});

test("a member's transcript is its own, and a member without a source says so", async () => {
  const live = liveFixture();
  live.append("user", "w1 line");
  const file = await sessionFileWith("other");
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1"), member("w2")],
    transcriptFor: (name) => {
      if (name === "w1") return { kind: "live", entries: live.entries };
      if (name === "w2") return { kind: "file", file };
      return undefined;
    },
  });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });

  await panel.refresh();
  const first = [...panel.render(80)].join("\n");
  assert.ok(first.includes("Preview: w1"), first);
  assert.ok(first.includes("w1 line"), first);

  panel.selectMember("w2");
  await panel.refresh();
  const second = [...panel.render(80)].join("\n");
  assert.ok(second.includes("Preview: w2"), second);
  assert.ok(second.includes("other"), second);
  assert.equal(second.includes("w1 line"), false, second);

  panel.selectMember("coordinator");
  await panel.refresh();
  const third = [...panel.render(80)].join("\n");
  assert.equal(third.includes("Preview:"), false, third);

  panel.handleInput("\r");
  const noticed = [...panel.render(80)].join("\n");
  assert.ok(noticed.includes("no transcript for coordinator"), noticed);
  assert.equal(noticed.includes("Transcript:"), false, noticed);
  panel.dispose();
});

test("a member whose session file is missing or holds no message draws an empty transcript", {
  timeout: 5000,
}, async () => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-"));
  const missing = path.join(base, "never-written.jsonl");
  const headerOnly = path.join(base, "crashed.jsonl");
  // `SessionManager.create` writes no file until the session holds a message, so a crash between
  // the header and the first message leaves this one line and nothing else.
  await writeFile(
    headerOnly,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "crashed",
      timestamp: "2025-01-01T00:00:00.000Z",
      cwd: "/work",
    })}\n`,
  );
  const fake = await fakeSource({
    members: [member("coordinator"), member("w2"), member("w3")],
    transcriptFor: (name) => {
      if (name === "w2") return { kind: "file", file: missing };
      if (name === "w3") return { kind: "file", file: headerOnly };
      return undefined;
    },
  });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });

  await panel.refresh();
  const missingPreview = [...panel.render(80)].join("\n");
  assert.equal(missingPreview.includes("Preview:"), false, missingPreview);
  const openedMissing = tui.next();
  panel.handleInput("\r");
  await openedMissing;
  const missingView = [...panel.render(80)];
  assert.ok(missingView.includes("Transcript: w2 · 0 messages"), missingView.join("\n"));
  assert.ok(missingView.includes("  no messages yet"), missingView.join("\n"));
  assert.equal(
    missingView.some((line) => line.includes("no transcript for")),
    false,
  );
  assert.equal(
    missingView.some((line) => line.includes("loading")),
    false,
  );

  panel.selectMember("w3");
  await panel.refresh();
  const headerPreview = [...panel.render(80)].join("\n");
  assert.equal(headerPreview.includes("Preview:"), false, headerPreview);
  const openedHeader = tui.next();
  panel.handleInput("\r");
  await openedHeader;
  const headerView = [...panel.render(80)];
  assert.ok(headerView.includes("Transcript: w3 · 0 messages"), headerView.join("\n"));
  assert.ok(headerView.includes("  no messages yet"), headerView.join("\n"));
  assert.equal(
    headerView.some((line) => line.includes("no transcript for")),
    false,
  );
  panel.dispose();
});

test("a replaced live session with the same entry count is read again", async () => {
  const dead = liveFixture();
  dead.append("user", "old one");
  dead.append("user", "old two");
  const revived = liveFixture();
  revived.append("user", "new one");
  revived.append("user", "new two");
  assert.equal(dead.entries.getEntryCount(), revived.entries.getEntryCount());
  let current = dead;
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1")],
    transcriptFor: (name) =>
      name === "w1" ? { kind: "live", entries: current.entries } : undefined,
  });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });

  await panel.refresh();
  const first = [...panel.render(80)].join("\n");
  assert.ok(first.includes("  user: old two"), first);
  assert.equal(first.includes("new two"), false, first);

  current = revived;
  await panel.refresh();
  const second = [...panel.render(80)].join("\n");
  assert.ok(second.includes("  user: new two"), second);
  assert.equal(second.includes("old two"), false, second);
  assert.equal(revived.reads(), 1);
  panel.dispose();
});

test("a refresh over a session file that cannot be read resolves and draws an empty transcript", async () => {
  // A directory opens read-only and fails on `read`, which is the shape of an unreadable session
  // file: the overlay must draw the empty transcript it draws for a missing one, not reject a tick
  // its own `#schedule` discards.
  const unreadable = await mkdtemp(path.join(tmpdir(), "pi-swarm-panel-unreadable-"));
  const fake = await fakeSource({
    members: [member("coordinator"), member("w2")],
    transcriptFor: (name) => (name === "w2" ? { kind: "file", file: unreadable } : undefined),
  });
  const tui = deferredTui();
  const panel = new SwarmPanel(fake.source, {
    compact: false,
    tui: tui.tui,
    intervalMs: 2_000_000,
  });

  await panel.refresh();
  const overview = [...panel.render(80)].join("\n");
  assert.equal(overview.includes("Preview:"), false, overview);

  const opened = tui.next();
  panel.handleInput("\r");
  await opened;
  const view = [...panel.render(80)];
  assert.ok(view.includes("Transcript: w2 · 0 messages"), view.join("\n"));
  assert.ok(view.includes("  no messages yet"), view.join("\n"));
  panel.dispose();
});
