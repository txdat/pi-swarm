import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import type { BoardPost } from "../../src/board/board-store.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import type { SwarmPanelSource } from "../../src/ui/overview.ts";
import { SwarmPanel } from "../../src/ui/panel.ts";
import { type PlanView, readPlan } from "../../src/ui/plan.ts";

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
    members: () => options.members,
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
