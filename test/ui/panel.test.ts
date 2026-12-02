import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { BoardPost } from "../../src/board/board-store.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import type { SwarmPanelSource } from "../../src/ui/overview.ts";
import { SwarmPanel } from "../../src/ui/panel.ts";
import type { PlanView } from "../../src/ui/plan.ts";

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
  readSeq: 0,
  lastPostSeq: 0,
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

const fakeSource = async (options: {
  members: readonly RosterMember[];
  transcript?: string;
  plan?: PlanView | null;
}): Promise<FakeSource> => {
  let posts: readonly BoardPost[] = [post(7, "hello")];
  let plan: PlanView | null = options.plan ?? { goal: "G", threads: [], tasks: [] };
  let planCalls = 0;
  let transcriptCalls = 0;
  const listeners = new Set<() => void>();
  const transcriptFile =
    options.transcript === undefined ? undefined : await sessionFileWith(options.transcript);
  const source = {
    title: () => "Demo",
    members: () => options.members,
    posts: (limit: number) => posts.slice(-limit),
    plan: async () => {
      planCalls += 1;
      return plan;
    },
    transcriptFile: (name: string) => {
      transcriptCalls += 1;
      return name === "w1" ? transcriptFile : undefined;
    },
    planFile: "/nonexistent/plan.json",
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
  const fake = await fakeSource({
    members: [member("coordinator"), member("w1")],
    transcript: "hi there",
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
  assert.deepEqual(compactLines, ["swarm · Demo · 0 working · 1 waiting · #7", "#7 w1: hello"]);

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

  fake.setPlan({ goal: "New", threads: [], tasks: [] });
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
