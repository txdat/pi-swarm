import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { RosterMember } from "../../src/runtime/roster.ts";
import { renderOverview, type SwarmSnapshot } from "../../src/ui/overview.ts";
import { parsePlan } from "../../src/ui/plan.ts";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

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

const snapshot = (
  plan: SwarmSnapshot["plan"],
  members: readonly RosterMember[],
): SwarmSnapshot => ({
  title: "Demo",
  plan,
  members,
  posts: [],
  transcript: [],
  selected: null,
  baseDir: "/work",
});

test("parsePlan reads the goal, the task summaries, and the threads of agy's document", () => {
  const raw = JSON.stringify({
    goal: {
      title: "Fix Hub split pane layouts",
      line: "Audit, fix, then verify in both themes.",
    },
    tasks: {
      auditor: "Audit split panes across states",
      fixer: "Put split panes in one card",
    },
    threads: [
      {
        id: "t-split",
        title: "Split pane cards",
        goal: "Panes share one card with clean headers.",
        tasks: ["auditor", "fixer"],
      },
    ],
  });

  assert.deepEqual(parsePlan(raw), {
    goal: {
      title: "Fix Hub split pane layouts",
      line: "Audit, fix, then verify in both themes.",
    },
    tasks: {
      auditor: "Audit split panes across states",
      fixer: "Put split panes in one card",
    },
    threads: [
      {
        id: "t-split",
        title: "Split pane cards",
        goal: "Panes share one card with clean headers.",
        tasks: ["auditor", "fixer"],
      },
    ],
  });
});

test("parsePlan yields null for a document that is not JSON, not an object, or wrong-typed", () => {
  const documents = [
    "{ not json",
    "[]",
    '{"tasks": []}',
    '{"threads": {}}',
    '{"goal": "Ship the parser and its docs", "tasks": [], "threads": []}',
  ];
  for (const document of documents) {
    assert.equal(parsePlan(document), null, document);
  }
});

test("parsePlan drops unusable entries and defaults what a writer has not reached", () => {
  const raw = JSON.stringify({
    goal: { title: "G", line: 7 },
    tasks: { a: "Task A", b: 7 },
    threads: [
      { id: "t1", tasks: ["a", 9, "b"] },
      { id: "t2", title: "Second", goal: "Second outcome", tasks: "a" },
      { id: "t3", goal: "Third outcome", tasks: ["a", 9] },
      { id: "t4", goal: "" },
      { goal: "No id" },
      "oops",
    ],
  });

  assert.deepEqual(parsePlan(raw), {
    goal: { title: "G", line: "" },
    tasks: { a: "Task A" },
    threads: [
      { id: "t2", title: "Second", goal: "Second outcome", tasks: [] },
      { id: "t3", title: "t3", goal: "Third outcome", tasks: ["a"] },
    ],
  });
});

test("parsePlan defaults an absent container and no title or goal key", () => {
  const cases: [string, unknown][] = [
    [
      JSON.stringify({
        goal: { title: "G", line: "L" },
        threads: [{ id: "t", title: "T", goal: "O", tasks: ["a"] }],
      }),
      {
        goal: { title: "G", line: "L" },
        tasks: {},
        threads: [{ id: "t", title: "T", goal: "O", tasks: ["a"] }],
      },
    ],
    [
      JSON.stringify({ goal: { title: "G", line: "L" } }),
      { goal: { title: "G", line: "L" }, tasks: {}, threads: [] },
    ],
    [
      JSON.stringify({ goal: {}, threads: [{ id: "t", goal: "O" }] }),
      { goal: null, tasks: {}, threads: [{ id: "t", title: "t", goal: "O", tasks: [] }] },
    ],
    [
      JSON.stringify({ tasks: { a: "Task A" }, threads: [{ id: "t", goal: "O" }] }),
      {
        goal: null,
        tasks: { a: "Task A" },
        threads: [{ id: "t", title: "t", goal: "O", tasks: [] }],
      },
    ],
    [
      JSON.stringify({
        goal: "Ship",
        tasks: { a: "Task A" },
        threads: [{ id: "t", goal: "O" }],
      }),
      null,
    ],
    [
      JSON.stringify({
        goal: null,
        tasks: { a: "Task A" },
        threads: [{ id: "t", goal: "O" }],
      }),
      null,
    ],
  ];

  for (const [document, expected] of cases) {
    assert.deepEqual(parsePlan(document), expected, document);
  }
});

test("renderOverview draws the goal, each outcome heading, and every worker summary", () => {
  const lines = renderOverview(
    snapshot(
      {
        goal: {
          title: "Fix Hub split pane layouts",
          line: "Audit, fix, then verify in both themes.",
        },
        tasks: {
          auditor: "Audit split panes across states",
          fixer: "Put split panes in one card",
          coordinator: "Keep the board moving",
        },
        threads: [
          {
            id: "t-split",
            title: "Split pane cards",
            goal: "Panes share one card with clean headers.",
            tasks: ["auditor", "fixer"],
          },
          { id: "t-docs", title: "Docs", goal: "Docs match the pane.", tasks: ["writer"] },
          {
            id: "t-more",
            title: "Follow-up",
            goal: "Reorders arrive.",
            tasks: ["auditor", "ghost"],
          },
        ],
      },
      [
        member("auditor"),
        member("fixer", { state: "working" }),
        member("writer"),
        member("coordinator", { state: "working" }),
      ],
    ),
    { hyperlinks: false },
  );

  assert.deepEqual(lines.slice(0, 9), [
    "Swarm: Demo · 1 working · 2 waiting · #0",
    "Goal: Fix Hub split pane layouts — Audit, fix, then verify in both themes.",
    "Outcome: Split pane cards — Panes share one card with clean headers.",
    "  ⏸️ auditor     faux/faux-1 waiting  Audit split panes across states",
    "  ▶️ fixer       faux/faux-1 working  Put split panes in one card",
    "Outcome: Docs — Docs match the pane.",
    "  ⏸️ writer      faux/faux-1 waiting",
    "Outcome: Follow-up — Reorders arrive.",
    "Unassigned",
  ]);
  assert.ok(
    lines.includes("  ▶️ coordinator faux/faux-1 working  Keep the board moving"),
    lines.join("\n"),
  );
  assert.equal(lines.includes("Roster"), false, lines.join("\n"));
});

test("renderOverview draws no goal line for a null goal and no line for an empty one", () => {
  const threads = [{ id: "t", title: "T", goal: "O", tasks: ["w1"] }];
  const members = [member("w1")];

  const titled = renderOverview(
    snapshot({ goal: { title: "G", line: "" }, tasks: {}, threads }, members),
    { hyperlinks: false },
  );
  assert.deepEqual(titled.slice(0, 3), [
    "Swarm: Demo · 0 working · 1 waiting · #0",
    "Goal: G",
    "Outcome: T — O",
  ]);

  const untitled = renderOverview(snapshot({ goal: null, tasks: {}, threads }, members), {
    hyperlinks: false,
  });
  assert.deepEqual(untitled.slice(0, 2), [
    "Swarm: Demo · 0 working · 1 waiting · #0",
    "Outcome: T — O",
  ]);
});

const skillSection = (markdown: string): string => {
  const heading = "## `plan.json`";
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, "skills/swarm-pane/SKILL.md has no plan.json section");
  const body = markdown.slice(start + heading.length);
  const next = body.indexOf("\n## ");
  return next < 0 ? body : body.slice(0, next);
};

test("the swarm-pane skill's plan.json section teaches agy's document", async () => {
  const section = skillSection(
    await readFile(path.join(repoRoot, "skills/swarm-pane/SKILL.md"), "utf8"),
  );
  const fence = /```json\n([\s\S]*?)```/.exec(section);
  assert.notEqual(fence, null, "the plan.json section has no json example");
  const example = JSON.parse(fence?.[1] ?? "null");
  const plan = parsePlan(JSON.stringify(example));

  assert.notEqual(plan, null, section);
  assert.ok((plan?.goal?.title ?? "") !== "", section);
  assert.ok((plan?.goal?.line ?? "") !== "", section);
  assert.ok(plan !== null && plan.threads.length > 0, section);
  for (const thread of plan?.threads ?? []) {
    assert.ok(thread.goal !== "", section);
    for (const worker of thread.tasks) {
      assert.ok((plan?.tasks[worker] ?? "") !== "", `${worker} has no summary`);
    }
  }

  const members = [
    member("coordinator"),
    ...(plan?.threads ?? []).flatMap((thread) => thread.tasks.map((name) => member(name))),
  ];
  const lines = renderOverview(snapshot(plan, members), { hyperlinks: false });
  assert.ok(
    lines.includes(`Goal: ${plan?.goal?.title ?? ""} — ${plan?.goal?.line ?? ""}`),
    lines.join("\n"),
  );
  for (const thread of plan?.threads ?? []) {
    assert.ok(lines.includes(`Outcome: ${thread.title} — ${thread.goal}`), lines.join("\n"));
  }

  assert.equal(JSON.stringify(example).includes("assignee"), false, section);
  assert.equal(JSON.stringify(example).includes("outcome"), false, section);
  for (const value of Object.values(example.tasks as Record<string, unknown>)) {
    assert.equal(typeof value, "string", section);
  }
  for (const thread of example.threads as Record<string, unknown>[]) {
    assert.equal("thread" in thread, false, section);
  }

  assert.equal(/\bassignee\b/.test(section), false, section);
  assert.equal(/\bthread\b/.test(section), false, section);
  for (const field of [
    "goal.title",
    "goal.line",
    "`tasks`",
    "`threads`",
    "`id`",
    "`title`",
    "`goal`",
  ]) {
    assert.ok(section.includes(field), `the plan.json section does not name ${field}`);
  }
  assert.match(section, /tasks` list names it/);
  assert.match(section, /previous `goal` string \+ `tasks` array form is malformed/);
});

test("parsePlan rejects a container that is present as null", () => {
  const documents = [
    '{"threads": null}',
    '{"tasks": null}',
    '{"goal": {"title": "G", "line": "L"}, "tasks": null, "threads": null}',
  ];
  for (const document of documents) {
    assert.equal(parsePlan(document), null, document);
  }
});

test("renderOverview reads only a worker's own summary", () => {
  const plan = {
    goal: null,
    tasks: {},
    threads: [{ id: "t", title: "T", goal: "O", tasks: ["constructor"] }],
  };
  const lines = renderOverview(snapshot(plan, [member("constructor")]), { hyperlinks: false });
  assert.deepEqual(lines.slice(0, 3), [
    "Swarm: Demo · 0 working · 1 waiting · #0",
    "Outcome: T — O",
    "  ⏸️ constructor faux/faux-1 waiting",
  ]);
});
