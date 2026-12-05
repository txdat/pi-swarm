import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { BoardPost } from "../../src/board/board-store.ts";
import type { RosterMember } from "../../src/runtime/roster.ts";
import { POINTER, STATE_MARK } from "../../src/ui/marks.ts";
import {
  FEED_POSTS,
  renderOverview,
  renderStatus,
  renderTranscript,
  renderWidget,
  type SwarmSnapshot,
  transcriptLines,
} from "../../src/ui/overview.ts";
import type { Paint } from "../../src/ui/style.ts";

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
  assert.ok(
    lineWith(flat, "w2").startsWith(`${POINTER} ${STATE_MARK.waiting} w2`),
    lineWith(flat, "w2"),
  );
  assert.ok(lineWith(flat, "w1").startsWith(`  ${STATE_MARK.waiting} w1`), lineWith(flat, "w1"));

  const plan = {
    goal: { title: "G", line: "" },
    tasks: { w1: "Render the overlay" },
    threads: [{ id: "t1", title: "Thread", goal: "Ship the overlay", tasks: ["w1"] }],
  };
  const grouped = renderOverview({ ...snapshot([]), members, plan, selected: "w1" });
  assert.ok(
    lineWith(grouped, "w1").startsWith(`${POINTER} ${STATE_MARK.waiting} w1`),
    lineWith(grouped, "w1"),
  );
  assert.ok(
    lineWith(grouped, "w2").startsWith(`  ${STATE_MARK.waiting} w2`),
    lineWith(grouped, "w2"),
  );
  assert.ok(lineWith(grouped, "Unassigned").includes("Unassigned"));
});

test("a member's row is one line with its model then state in columns before the plan's summary", () => {
  const plan = {
    goal: null,
    tasks: { w1: "Render the overlay" },
    threads: [{ id: "t1", title: "Thread", goal: "Ship it", tasks: ["w1", "w2"] }],
  };
  const members = [rosterMember("w1"), rosterMember("w2", { state: "working" })];
  const lines = renderOverview({ ...snapshot([]), members, plan, selected: "w1" });

  assert.ok(lines.includes(`  ${STATE_MARK.working} w2 faux/faux-1 working`), lines.join("\n"));
  const first = lineWith(lines, "w1");
  assert.ok(
    first.startsWith(`${POINTER} ${STATE_MARK.waiting} w1 faux/faux-1 waiting  Render the overlay`),
    first,
  );
  // The role is not part of the compact row; `swarm(status)` reports it.
  assert.equal(first.includes("worker"), false, first);
});

test("every member's model sits in one column, elided only past the cap", () => {
  const ref = "opencode-go/deepseek-v4.1-flash";
  const members = [
    rosterMember("w1", { model: ref }),
    rosterMember("w2", { model: "x/1" }),
    rosterMember("w3", { model: null }),
  ];
  const lines = renderOverview({ ...snapshot([]), members });

  // The widest ref sets the column, and a member with no model keeps its place in it.
  assert.deepEqual(lines.slice(2), [
    `  ${STATE_MARK.waiting} w1 ${ref} waiting`,
    `  ${STATE_MARK.waiting} w2 ${"x/1".padEnd(ref.length)} waiting`,
    `  ${STATE_MARK.waiting} w3 ${"-".padEnd(ref.length)} waiting`,
  ]);

  // A long name widens its own column only; the model column keeps every row's state aligned.
  const wide = renderOverview({
    ...snapshot([]),
    members: [...members, rosterMember("long-name-worker", { model: "x/1" })],
  });
  const rows = wide.slice(2);
  assert.deepEqual(new Set(rows.map((line) => line.indexOf("waiting"))).size, 1, wide.join("\n"));
  assert.ok(
    rows.includes(`  ${STATE_MARK.waiting} ${"w2".padEnd(16)} ${"x/1".padEnd(ref.length)} waiting`),
    wide.join("\n"),
  );

  // A ref past the cap is elided in its middle, so the state column and summary still hold and the
  // head and tail that name the model survive.
  const capped = renderOverview({
    ...snapshot([]),
    members: [rosterMember("w1", { model: `p/${"m".repeat(40)}` })],
  });
  assert.deepEqual(capped.slice(2), [
    `  ${STATE_MARK.waiting} w1 p/mmmmmmmmm…${"m".repeat(22)} waiting`,
  ]);
});

test("two long refs that differ only past the cap still render as different models", () => {
  const shared = "opencode-go/deepseek-v4.1-flash-2026";
  const lines = renderOverview({
    ...snapshot([]),
    members: [
      rosterMember("w1", { model: `${shared}0101` }),
      rosterMember("w2", { model: `${shared}0202` }),
    ],
  });
  const row = (name: string): string => lineWith(lines, ` ${name} `);

  assert.equal(row("w1"), `  ${STATE_MARK.waiting} w1 opencode-go…ek-v4.1-flash-20260101 waiting`);
  assert.equal(row("w2"), `  ${STATE_MARK.waiting} w2 opencode-go…ek-v4.1-flash-20260202 waiting`);
  assert.notEqual(row("w1"), row("w2"));
});

test("the overlay caps the feed and keeps a screenshot line clickable", () => {
  const posts = Array.from({ length: 20 }, (_, index) =>
    post(index + 1, index === 19 ? "last\nScreenshot: /tmp/shot.png | cap" : `post-${index + 1}`),
  );
  const lines = renderOverview(snapshot(posts), { hyperlinks: false });
  const feed = lines.filter((line) => line.startsWith("#"));

  assert.equal(feed.length, FEED_POSTS, lines.join("\n"));
  assert.equal(feed[0]?.startsWith(`#${20 - FEED_POSTS + 1} `), true, feed.join("\n"));
  assert.ok(feed.includes("#20 w1: last"), lines.join("\n"));
  assert.ok(lineWith(lines, "/tmp/shot.png").startsWith("  "), lineWith(lines, "/tmp/shot.png"));
  assert.equal(feed.at(-1), "#20 w1: last", feed.join("\n"));
});

test("the widget is one line and the status carries the newest post instead", () => {
  const lines = renderWidget(snapshot([post(7, "hello there")]));
  assert.deepEqual(lines, ["swarm · Demo · 0 working · 1 waiting · #7"]);
});

test("an empty board has no status line at all", () => {
  assert.equal(renderStatus(snapshot([])), undefined);
  assert.equal(renderStatus(snapshot([post(1, "hi\nthere")])), "#1 w1: hi");
});

test("the selection cursor is one cell wide, so the columns hold", () => {
  assert.equal(visibleWidth(POINTER), 1);
});

test("a themed draw paints the same lines a plain draw prints", () => {
  const paint: Paint = {
    fg: (token, text) => `<${token}>${text}</${token}>`,
    bold: (text) => `<b>${text}</b>`,
  };
  const plan = {
    goal: { title: "G", line: "L" },
    tasks: { w1: "Own the pane" },
    threads: [{ id: "t", title: "Pane", goal: "Ships", tasks: ["w1"] }],
  };
  const base = {
    ...snapshot([post(1, "hello")]),
    plan,
    members: [rosterMember("w1"), rosterMember("w2", { state: "working" })],
    selected: "w1",
    transcript: ["assistant: on it"],
  };

  const plain = renderOverview(base, { hyperlinks: false });
  const styled = renderOverview(base, { hyperlinks: false, paint });

  assert.equal(styled.length, plain.length, styled.join("\n"));
  assert.ok(styled[0]?.includes("<b>Swarm: Demo</b>"), styled[0]);
  assert.ok(styled[0]?.includes("<muted>1 working · 1 waiting</muted>"), styled[0]);
  assert.ok(styled.includes(`<muted>Goal:</muted> <b>G</b> <dim>— L</dim>`), styled.join("\n"));
  assert.ok(
    styled.includes(`<muted>Outcome:</muted> <b>Pane</b> <dim>— Ships</dim>`),
    styled.join("\n"),
  );
  // The selected row is bold with a painted cursor; the state mark carries the state's color.
  assert.ok(
    styled.some(
      (line) => line.includes(`<b><accent>${POINTER}</accent></b>`) && line.includes("<b>w1"),
    ),
    styled.join("\n"),
  );
  assert.ok(
    styled.some((line) => line.includes("<accent>▶️</accent>") && line.includes("<muted>working")),
    styled.join("\n"),
  );
  assert.ok(
    styled.some((line) => line.includes("<dim>#1</dim> <accent>w1</accent>: hello")),
    styled.join("\n"),
  );
  assert.ok(
    styled.some((line) => line.includes("<muted>Preview:</muted> <b>w1</b>")),
    styled.join("\n"),
  );
  assert.ok(
    styled.some((line) => line.trimStart().startsWith("<dim>assistant:</dim> on it")),
    styled.join("\n"),
  );
});

test("the transcript view keeps a message's own lines under its role", () => {
  const lines = renderTranscript("w1", ["user: one", "assistant: two\nthree"]);

  assert.deepEqual(lines, [
    "Transcript: w1 · 2 messages",
    "",
    "  user: one",
    "  assistant: two",
    "    three",
  ]);
  assert.deepEqual(renderTranscript("w1", []), [
    "Transcript: w1 · 0 messages",
    "  no messages yet",
  ]);
  assert.deepEqual(renderTranscript("w1", undefined), ["Transcript: w1", "  loading…"]);
});

test("the transcript view paints the header and each role", () => {
  const paint: Paint = {
    fg: (token, text) => `<${token}>${text}</${token}>`,
    bold: (text) => `<b>${text}</b>`,
  };
  const lines = renderTranscript("w1", ["assistant: on it"], paint);

  assert.equal(lines[0], "<muted>Transcript:</muted> <b>w1</b> <dim>· 1 messages</dim>");
  assert.equal(lines[2], "  <dim>assistant:</dim> on it");
});

/** One real session file holding `messages` in order, so the tail reader parses what pi writes. */
const sessionFileOf = async (
  messages: readonly { role: "user" | "assistant"; content: string }[],
): Promise<string> => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-overview-"));
  const cwd = path.join(base, "repo");
  await mkdir(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, path.join(base, "sessions"));
  for (const message of messages) {
    manager.appendMessage(
      message.role === "user"
        ? { role: "user", content: message.content, timestamp: Date.now() }
        : fauxAssistantMessage(message.content),
    );
  }
  const file = manager.getSessionFile();
  if (file === undefined) throw new Error("the fixture session has no file");
  return file;
};

test("a live session and its file draw the same transcript lines", async () => {
  const file = await sessionFileOf([
    { role: "user", content: "work" },
    { role: "assistant", content: "two words" },
    { role: "user", content: "last" },
  ]);

  const live = await transcriptLines(
    { kind: "live", entries: SessionManager.open(file) },
    200,
    false,
  );
  const stopped = await transcriptLines({ kind: "file", file }, 200, false);
  assert.deepEqual(live, stopped);
  assert.deepEqual(live, ["user: work", "assistant: two words", "user: last"]);

  const liveTail = await transcriptLines(
    { kind: "live", entries: SessionManager.open(file) },
    2,
    true,
  );
  const stoppedTail = await transcriptLines({ kind: "file", file }, 2, true);
  assert.deepEqual(liveTail, stoppedTail);
  assert.deepEqual(liveTail, ["assistant: two words", "user: last"]);
});

test("a stopped member's transcript is the newest messages across windows", async () => {
  const file = await sessionFileOf(
    Array.from({ length: 5000 }, (_, index) => ({
      role: "user" as const,
      content: `m${index + 1} ${"z".repeat(400)}`,
    })),
  );

  const lines = await transcriptLines({ kind: "file", file }, 200, false);
  assert.equal(lines.length, 200);
  assert.equal(lines[0], `user: m4801 ${"z".repeat(400)}`);
  assert.equal(lines.at(-1), `user: m5000 ${"z".repeat(400)}`);
  assert.equal(
    lines.some((line) => line.includes("m4800 ")),
    false,
    "a 201st message means the tail is one wider than the limit",
  );
  for (const line of lines) assert.match(line, /^user: m\d+ z{400}$/);
});

test("a message longer than one read window still draws whole", async () => {
  const file = await sessionFileOf([
    { role: "user", content: `${"y".repeat(200_000)}TAIL-MARKER` },
    { role: "assistant", content: "after" },
  ]);

  const lines = await transcriptLines({ kind: "file", file }, 200, false);
  assert.equal(lines.length, 2);
  const [first, second] = lines;
  assert.ok(first?.startsWith("user: yyy"), first);
  assert.ok(first?.endsWith("TAIL-MARKER"), first?.slice(-40));
  assert.equal(second, "assistant: after");
});

test("a half-written last line is skipped and the messages before it draw", async () => {
  const file = await sessionFileOf([
    { role: "user", content: "m1" },
    { role: "user", content: "m2" },
    { role: "user", content: "m3" },
  ]);
  // The tail a worker killed mid-append leaves: a complete-looking entry with no newline and no end.
  await appendFile(file, '{"type":"message","id":"e4","message":{"role":"user","content":"hal');

  assert.deepEqual(await transcriptLines({ kind: "file", file }, 200, false), [
    "user: m1",
    "user: m2",
    "user: m3",
  ]);
});

test("a tail read costs a fraction of the whole-file parse", async () => {
  const file = await sessionFileOf(
    Array.from({ length: 20_000 }, (_, index) => ({
      role: "user" as const,
      content: `m${index + 1} ${"w".repeat(176)}`,
    })),
  );

  // The whole-file parse runs first, so the tail read is not measured on a warmer fixture.
  const fullStart = performance.now();
  const entries = SessionManager.open(file).getEntries();
  const fullMs = performance.now() - fullStart;
  const tailStart = performance.now();
  const lines = await transcriptLines({ kind: "file", file }, 200, false);
  const tailMs = performance.now() - tailStart;

  assert.equal(entries.length, 20_000);
  assert.ok(tailMs * 5 < fullMs, `${tailMs.toFixed(1)} ms against ${fullMs.toFixed(1)} ms`);
  assert.equal(lines.length, 200);
  assert.equal(lines[0], `user: m19801 ${"w".repeat(176)}`);
  assert.equal(lines.at(-1), `user: m20000 ${"w".repeat(176)}`);
});

test("a path that opens but cannot be read answers no messages", async () => {
  // A directory opens read-only and refuses `read` with EISDIR, the way an unreadable device or a
  // vanished file refuses with EIO: the tail read must answer nothing, because the tick that reads
  // it is not awaited by any caller that could catch a rejection.
  const unreadable = await mkdtemp(path.join(tmpdir(), "pi-swarm-unreadable-"));

  assert.deepEqual(await transcriptLines({ kind: "file", file: unreadable }, 200, false), []);
});
