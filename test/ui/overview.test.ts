import assert from "node:assert/strict";
import test from "node:test";
import type { BoardPost } from "../../src/board/board-store.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import { renderOverview, type SwarmSnapshot } from "../../src/ui/overview.ts";

const rosterMember = (name: string, overrides: Partial<RosterMember> = {}): RosterMember => ({
  name,
  role: "worker",
  state: "waiting",
  model: "faux/faux-1",
  channels: ["main"],
  spawner: "coordinator",
  depth: 1,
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

const snapshot = (posts: readonly BoardPost[]): SwarmSnapshot => ({
  title: "Demo",
  plan: null,
  members: [rosterMember("w1")],
  posts,
  transcript: [],
  selected: null,
  baseDir: "/work",
});

const lineWith = (lines: readonly string[], needle: string): string => {
  const line = lines.find((entry) => entry.includes(needle));
  if (line === undefined) throw new Error(`no rendered line contains ${JSON.stringify(needle)}`);
  return line;
};

test("Screenshot lines become clickable paths and other lines stay as they are", () => {
  const posts = [
    post(1, "Screenshot: /tmp/shot.png | header renders"),
    post(2, "screenshot"),
    post(3, "Screenshot: shots/a.png | rel"),
    post(4, "Screenshot:   | no path"),
  ];

  const linked = renderOverview(snapshot(posts), { hyperlinks: true });
  const first = lineWith(linked, "/tmp/shot.png");
  assert.ok(first.includes("\u001b]8;;file:///tmp/shot.png\u001b\\"), first);
  assert.ok(first.includes("/tmp/shot.png"), first);
  assert.ok(first.includes("header renders"), first);
  assert.ok(first.includes("\u001b]8;;\u001b\\"), first);
  assert.equal(first.includes("Screenshot:"), false, first);
  const relative = lineWith(linked, "shots/a.png");
  assert.ok(relative.includes("\u001b]8;;file:///work/shots/a.png\u001b\\"), relative);
  assert.ok(relative.includes("rel"), relative);

  const plain = renderOverview(snapshot(posts), { hyperlinks: false });
  assert.ok(lineWith(plain, "/tmp/shot.png").includes("/tmp/shot.png — header renders"));
  assert.equal(plain.join("\n").includes("\u001b]8"), false);
  assert.ok(lineWith(plain, "shots/a.png").includes("/work/shots/a.png — rel"));
  assert.ok(lineWith(plain, "screenshot").includes("screenshot"));
  assert.ok(plain.join("\n").includes("Screenshot:   | no path"));
});

test("the selected member carries a cursor and every other member keeps the indent", () => {
  const members = [rosterMember("w1"), rosterMember("w2")];
  const flat = renderOverview({ ...snapshot([]), members, selected: "w2" });
  assert.ok(lineWith(flat, "w2 (").startsWith("> w2 ("), lineWith(flat, "w2 ("));
  assert.ok(lineWith(flat, "w1 (").startsWith("  w1 ("), lineWith(flat, "w1 ("));

  const plan = {
    goal: { title: "G", line: "" },
    tasks: { w1: "Render the overlay" },
    threads: [{ id: "t1", title: "Thread", goal: "Ship the overlay", tasks: ["w1"] }],
  };
  const grouped = renderOverview({ ...snapshot([]), members, plan, selected: "w1" });
  assert.ok(lineWith(grouped, "w1 (").startsWith("> w1 ("), lineWith(grouped, "w1 ("));
  assert.ok(lineWith(grouped, "w2 (").startsWith("  w2 ("), lineWith(grouped, "w2 ("));
  assert.ok(lineWith(grouped, "Unassigned").includes("Unassigned"));
});
