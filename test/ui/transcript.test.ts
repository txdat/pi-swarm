import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AssistantMessageComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  SessionManager,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Spacer, Text } from "@earendil-works/pi-tui";
import { RESUME_PROMPT, TICK_PROMPT } from "../../src/extension/watchdog.ts";
import type { TranscriptMessage } from "../../src/runtime/worker-runtime.ts";
import { PLAIN } from "../../src/ui/overview.ts";
import {
  type HistoryOptions,
  messageLabel,
  TranscriptBody,
  TranscriptView,
  transcriptSettings,
} from "../../src/ui/transcript.ts";
import {
  assistant,
  call,
  compaction,
  ensureTheme,
  expandKeys,
  fakeTranscripts,
  fakeTui,
  lettersOutput,
  manyUsers,
  member,
  nonBlank,
  plain,
  settingsDefaults,
  snapshot,
  strip,
  text,
  thinking,
  toolResult,
  user,
} from "./transcript-fixture.ts";

ensureTheme();

const options = (settings = settingsDefaults) => ({ cwd: "/w", settings, tui: fakeTui() });
const historyComponents = (
  messages: readonly TranscriptMessage[],
  historyOptions: HistoryOptions,
) => {
  const body = new TranscriptBody(historyOptions);
  body.load({ messages: [...messages], streaming: undefined, pendingToolCalls: new Set() }, 0);
  return body.components();
};
const content = (components: readonly Component[]): Component[] =>
  components.filter((component) => !(component instanceof Spacer));
const render = (components: readonly Component[]): string[] =>
  strip(components.flatMap((component) => [...component.render(80)]));
const kinds = (components: readonly Component[]): string[] =>
  content(components).map((component) => component.constructor.name);
const count = (components: readonly Component[], kind: new (...args: never[]) => Component) =>
  components.filter((component) => component instanceof kind).length;
const rowIndex = (lines: readonly string[], needle: string): number =>
  lines.findIndex((line) => line.trim().includes(needle));

test("every message kind maps to Pi's component, in order, with results attached by id", () => {
  const messages = [
    user("#4 coordinator: start"),
    assistant([thinking("plan it"), text("Starting."), call("bash", "t1", { command: "ls" })], {
      stopReason: "toolUse",
    }),
    toolResult("t1", "a.txt"),
    assistant([call("read", "t2", { path: "a.txt" })], {
      stopReason: "error",
      errorMessage: "boom",
    }),
    compaction("Earlier work"),
    { role: "branchSummary", summary: "Other branch", fromId: "x", timestamp: 1 },
    { role: "custom", customType: "note", content: "shown", display: true, timestamp: 1 },
    { role: "custom", customType: "note", content: "hidden", display: false, timestamp: 1 },
    {
      role: "bashExecution",
      command: "pwd",
      output: "/w",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 1,
    },
  ] as never[];
  const components = historyComponents(messages, options());
  assert.deepEqual(
    content(components).map((component) => component.constructor),
    [
      Text,
      UserMessageComponent,
      AssistantMessageComponent,
      ToolExecutionComponent,
      AssistantMessageComponent,
      ToolExecutionComponent,
      CompactionSummaryMessageComponent,
      BranchSummaryMessageComponent,
      CustomMessageComponent,
    ],
  );
  assert.equal(plain(content(components)[0]).join("").trim(), "wake");
  const lines = render(components);
  for (const needle of [
    "start",
    "Starting.",
    "plan it",
    "$ ls",
    "a.txt",
    "read a.txt",
    "boom",
    "shown",
  ]) {
    assert.ok(rowIndex(lines, needle) >= 0, `missing ${needle}`);
  }
  assert.ok(lines.findIndex((line) => line.trim() === "a.txt") > rowIndex(lines, "$ ls"));
  assert.ok(rowIndex(lines, "boom") > rowIndex(lines, "read a.txt"));
  assert.equal(rowIndex(lines, "hidden"), -1);
  assert.equal(rowIndex(lines, "pwd"), -1);
});

test("an aborted reply marks its rows failed with Operation aborted and ignores the late result", () => {
  const components = historyComponents(
    [
      assistant([call("bash", "t9", { command: "sleep 9" })], { stopReason: "aborted" }),
      toolResult("t9", "late"),
    ],
    options(),
  );
  const lines = nonBlank(render(components));
  assert.ok(
    lines.indexOf("Operation aborted") > lines.findIndex((line) => line.includes("$ sleep 9")),
  );
  assert.ok(!lines.includes("late"));
});

test("kind labels cover the four runtime formats and nothing else", () => {
  const cases: [string, string | undefined][] = [
    ['build\n\nYou are "w1" (spawner: coordinator, workspace: inherit /w, brief: #3).', "brief"],
    ['You are "w1" (spawner: coordinator, workspace: inherit /w).\n#3 coordinator: build', "brief"],
    ["#7 w2: @w1 done", "wake"],
    [
      "(3 older matching posts omitted; use read_board with since < 9 if needed)\n#9 w2: hi",
      "wake",
    ],
    [
      '"coordinator" switched your model to "faux/faux-2". Continue your unfinished work.',
      "model switch",
    ],
    [TICK_PROMPT, "monitor tick"],
    [RESUME_PROMPT, "monitor tick"],
    ["please look at #7", undefined],
    ["You are here", undefined],
  ];
  for (const [input, label] of cases) assert.equal(messageLabel(input), label, input);
});

test("display settings default to Pi's, pass through when set, and hide thinking on request", () => {
  assert.deepEqual(transcriptSettings({}), settingsDefaults);
  const set = transcriptSettings({
    hideThinkingBlock: true,
    outputPad: 0,
    markdown: { codeBlockIndent: "    " },
    terminal: { showImages: false, imageWidthCells: 40 },
  });
  assert.deepEqual(set, {
    hideThinkingBlock: true,
    outputPad: 0,
    codeBlockIndent: "    ",
    showImages: false,
    imageWidthCells: 40,
  });
  assert.deepEqual(
    transcriptSettings({ outputPad: 5, terminal: { imageWidthCells: Number.NaN } }),
    settingsDefaults,
  );
  const reply = [assistant([thinking("plan it"), text("Done.")])];
  const shown = render(historyComponents(reply, options(transcriptSettings({}))));
  const hidden = render(historyComponents(reply, options(set)));
  assert.ok(rowIndex(shown, "plan it") >= 0 && rowIndex(shown, "Done.") >= 0);
  assert.equal(rowIndex(hidden, "plan it"), -1);
  assert.ok(rowIndex(hidden, "Done.") >= 0);
});

const openView = (
  messages: ReturnType<typeof snapshot>["messages"],
  extra: Partial<ReturnType<typeof snapshot>> = {},
  settings = settingsDefaults,
) => {
  const fake = fakeTranscripts([member("coordinator"), member("w1")]);
  fake.setLive("w1", snapshot("s1", messages, extra));
  const tui = fakeTui();
  const view = new TranscriptView({
    name: "w1",
    source: fake.source,
    tui,
    paint: PLAIN,
    keybindings: expandKeys,
    settings,
  });
  return { fake, view, tui };
};

const userTexts = (view: TranscriptView): string[] =>
  view
    .components()
    .filter((component) => component instanceof UserMessageComponent)
    .map((component) => plain(component).join(" ").trim());

const event = (type: string, fields: Record<string, unknown> = {}) => ({ type, ...fields });

test("205 messages draw the last 200 under an earlier-messages line, drop an orphaned result, and move the cap live", () => {
  const messages = [
    ...manyUsers(4, "m"),
    assistant([call("bash", "cut", { command: "ls" })], { stopReason: "toolUse" }),
    toolResult("cut", "orphan"),
    ...Array.from({ length: 199 }, (_, index) => user(`m${index + 6}`)),
  ];
  assert.equal(messages.length, 205);
  const { fake, view } = openView(messages);
  const first = view.components();
  assert.equal(plain(first[0]).join("").trim(), "5 earlier messages not shown");
  const lines = render(first);
  assert.equal(rowIndex(lines, "$ ls"), -1);
  assert.equal(rowIndex(lines, "orphan"), -1);
  const users = userTexts(view);
  assert.equal(users.length, 199);
  assert.equal(users[0], "m6");
  assert.equal(users.at(-1), "m204");

  const live = user("m205");
  fake.emit("w1", event("message_start", { message: live }));
  fake.emit("w1", event("message_end", { message: live }));
  const result = toolResult("zz", "late");
  fake.emit("w1", event("message_start", { message: result }));
  fake.emit("w1", event("message_end", { message: result }));
  assert.equal(plain(view.components()[0]).join("").trim(), "7 earlier messages not shown");
  const after = userTexts(view);
  assert.equal(after[0], "m7");
  assert.equal(after.at(-1), "m205");
  assert.ok(!after.includes("m6"));
  view.dispose();
});

test("a live stream builds one reply, one row per tool call, ignores nested events, drops an unfinished reply, and rebuilds on compaction", () => {
  const { fake, view } = openView([]);
  const start = (message: unknown) => fake.emit("w1", event("message_start", { message }));
  const update = (message: unknown) => fake.emit("w1", event("message_update", { message }));
  start(user("#5 coordinator: @w1 go"));
  start(assistant([]));
  update(assistant([text("Look")]));
  update(assistant([text("Looking"), call("bash", "b1", { command: "ls" })]));
  update(assistant([text("Looking"), call("bash", "b1", { command: "ls -la" })]));
  fake.emit(
    "w1",
    event("message_end", {
      message: assistant([text("Looking"), call("bash", "b1", { command: "ls -la" })], {
        stopReason: "toolUse",
      }),
    }),
  );
  fake.emit(
    "w1",
    event("tool_execution_start", {
      toolCallId: "b1",
      toolName: "bash",
      args: { command: "ls -la" },
    }),
  );
  fake.emit(
    "w1",
    event("tool_execution_update", {
      toolCallId: "b1",
      toolName: "bash",
      args: { command: "ls -la" },
      partialResult: { content: [{ type: "text", text: "a" }] },
    }),
  );
  fake.emit(
    "w1",
    event("tool_execution_end", {
      toolCallId: "b1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "a\nb" }], details: undefined },
      isError: false,
    }),
  );
  fake.emit(
    "w1",
    event("tool_execution_start", {
      toolCallId: "n1",
      toolName: "bash",
      args: { command: "nested" },
      parentToolCallId: "b1",
    }),
  );
  start(assistant([text("partial")]));
  fake.emit("w1", event("agent_end", { messages: [], willRetry: false }));

  const components = view.components();
  const lines = render(components);
  assert.equal(content(components)[0].constructor, Text);
  assert.equal(plain(content(components)[0]).join("").trim(), "wake");
  assert.ok(rowIndex(lines, "@w1 go") >= 0);
  assert.equal(count(components, AssistantMessageComponent), 1);
  assert.equal(count(components, ToolExecutionComponent), 1);
  assert.ok(rowIndex(lines, "Looking") >= 0);
  const compact = nonBlank(lines);
  const row = compact.indexOf("$ ls -la");
  assert.ok(row >= 0);
  assert.deepEqual(compact.slice(row + 1, row + 3), ["a", "b"], compact.join("|"));
  assert.equal(rowIndex(lines, "nested"), -1);
  assert.equal(rowIndex(lines, "partial"), -1);

  fake.setLive("w1", snapshot("s1", [compaction("Squashed"), user("after")]));
  fake.emit(
    "w1",
    event("compaction_end", {
      reason: "manual",
      aborted: false,
      willRetry: false,
      result: { summary: "Squashed", tokensBefore: 1000 },
    }),
  );
  assert.deepEqual(kinds(view.components()), [
    "UserMessageComponent",
    "CompactionSummaryMessageComponent",
  ]);
  const rebuilt = render(view.components());
  for (const gone of ["Looking", "$ ls -la", "go"]) assert.equal(rowIndex(rebuilt, gone), -1, gone);
  assert.ok(rowIndex(rebuilt, "after") >= 0);
  assert.equal(fake.observeCalls(), 1);
  assert.equal(fake.unsubscribeCalls(), 0);
  view.dispose();
});

test("opening mid-stream shows the in-progress reply and its tool call once", () => {
  const { fake, view } = openView([user("#1 coordinator: go")], {
    streaming: assistant([text("Wor"), call("bash", "s1", { command: "ec" })]),
  });
  const final = assistant([text("Working"), call("bash", "s1", { command: "echo hi" })], {
    stopReason: "toolUse",
  });
  fake.emit(
    "w1",
    event("message_update", {
      message: assistant([text("Working"), call("bash", "s1", { command: "echo hi" })]),
    }),
  );
  fake.emit("w1", event("message_end", { message: final }));
  fake.emit(
    "w1",
    event("tool_execution_start", {
      toolCallId: "s1",
      toolName: "bash",
      args: { command: "echo hi" },
    }),
  );
  fake.emit(
    "w1",
    event("tool_execution_end", {
      toolCallId: "s1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "hi" }] },
      isError: false,
    }),
  );
  const components = view.components();
  const lines = render(components);
  assert.equal(count(components, AssistantMessageComponent), 1);
  assert.equal(count(components, UserMessageComponent), 1);
  assert.equal(count(components, ToolExecutionComponent), 1);
  assert.ok(lines.some((line) => line.trim() === "Working"));
  assert.ok(!lines.some((line) => line.trim() === "Wor"));
  const compact = nonBlank(lines);
  const row = compact.indexOf("$ echo hi");
  assert.ok(row >= 0 && compact[row + 1] === "hi", compact.join("|"));
  view.dispose();
});

test("opening while a tool runs gives the running row its result once", () => {
  const { fake, view } = openView(
    [
      user("#1 coordinator: go"),
      assistant([call("bash", "r1", { command: "sleep 1; echo done" })], { stopReason: "toolUse" }),
    ],
    { pendingToolCalls: new Set(["r1"]) },
  );
  const before = nonBlank(render(view.components()));
  const row = before.indexOf("$ sleep 1; echo done");
  assert.ok(row >= 0);
  assert.equal(before.length, row + 1, `the running row shows output: ${before.join("|")}`);
  assert.ok(!before.includes("done"));
  fake.emit(
    "w1",
    event("tool_execution_update", {
      toolCallId: "r1",
      toolName: "bash",
      args: {},
      partialResult: { content: [{ type: "text", text: "do" }] },
    }),
  );
  fake.emit(
    "w1",
    event("tool_execution_end", {
      toolCallId: "r1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "done" }] },
      isError: false,
    }),
  );
  const after = nonBlank(render(view.components()));
  assert.equal(after.filter((line) => line.includes("$ sleep 1; echo done")).length, 1);
  assert.equal(after[after.indexOf("$ sleep 1; echo done") + 1], "done");
  view.dispose();
});

test("a snapshot that already holds the events' messages draws and counts each once", () => {
  const held = user("#2 coordinator: more");
  const one = openView([user("#1 coordinator: go")], { streaming: held });
  one.fake.emit("w1", event("message_start", { message: held }));
  one.fake.emit("w1", event("message_end", { message: held }));
  const components = one.view.components();
  const texts = userTexts(one.view);
  assert.equal(texts.length, 2);
  assert.ok(texts[0].includes("go") && texts[1].includes("more"));
  assert.equal(render(components).filter((line) => line.trim() === "wake").length, 2);
  one.view.dispose();

  const result = toolResult("x", "late");
  const two = openView([...manyUsers(200, "m"), result]);
  const firstRender = render(two.view.components());
  assert.equal(firstRender[0].trim(), "1 earlier messages not shown");
  two.fake.emit("w1", event("message_start", { message: result }));
  two.fake.emit("w1", event("message_end", { message: result }));
  const secondRender = render(two.view.components());
  assert.equal(secondRender[0].trim(), "1 earlier messages not shown");
  assert.deepEqual(secondRender, firstRender);
  two.view.dispose();
});

const UP = "\x1b[A";
const PAGE_DOWN = "\x1b[6~";

const body = (view: TranscriptView): string[] => strip(view.render(80)).slice(1, -1);
/** The very first body line: an anchored toggle keeps this exact line at the top. */
const topLine = (view: TranscriptView): string => body(view)[0]?.trim() ?? "";
const lastText = (lines: readonly string[]): string =>
  [...lines]
    .reverse()
    .map((line) => line.trim())
    .find((line) => line !== "") ?? "";

const toggleMessages = () => [
  assistant([call("bash", "b1", { command: "one" }), call("bash", "b2", { command: "two" })], {
    stopReason: "toolUse",
  }),
  toolResult("b1", lettersOutput("a", 7)),
  toolResult("b2", lettersOutput("h", 7)),
  user("anchor"),
  ...manyUsers(30),
];

const openRows = (messages: ReturnType<typeof toggleMessages>, rows: number, fill = false) => {
  const fake = fakeTranscripts([member("coordinator"), member("w1")]);
  fake.setLive("w1", snapshot("s1", messages));
  const tui = fakeTui(rows);
  const view = new TranscriptView({
    name: "w1",
    source: fake.source,
    tui,
    paint: PLAIN,
    keybindings: expandKeys,
    settings: settingsDefaults,
    fill,
  });
  return { fake, view, tui };
};

test("the configured expand key toggles every row, ctrl+o does not, and the top component stays anchored", () => {
  const { view } = openRows(toggleMessages(), 12);
  for (let step = 0; step < 200 && topLine(view) !== "anchor"; step += 1) view.handleInput(UP);
  assert.equal(topLine(view), "anchor");

  const before = strip(view.render(80));
  view.handleInput("\x0f");
  assert.deepEqual(strip(view.render(80)), before);

  view.handleInput("\x05");
  assert.equal(topLine(view), "anchor");
  const whole = render(view.components());
  assert.ok(whole.some((line) => line.trim() === "a") && whole.some((line) => line.trim() === "h"));

  view.handleInput("\x05");
  assert.equal(topLine(view), "anchor");
  const collapsed = render(view.components());
  assert.ok(!collapsed.some((line) => line.trim() === "a"));
  assert.ok(!collapsed.some((line) => line.trim() === "h"));
  assert.ok(strip(view.render(80)).at(-1)?.endsWith("ctrl+e expand"));
  view.dispose();
});

test("while following, toggling keeps the bottom in view", () => {
  const { view } = openRows(toggleMessages(), 12);
  view.handleInput("\x05");
  assert.equal(lastText(body(view)), "u29");
  view.dispose();
});

test("the view shows a header, fills the screen, and follows new output until scrolled up", () => {
  const fake = fakeTranscripts([
    member("coordinator"),
    member("w1", {
      workspaceRecord: {
        mode: "share",
        path: "/w/ws",
        managed: true,
        cleanupPending: false,
        repoRoot: "/w",
      },
    }),
  ]);
  fake.setLive("w1", snapshot("s1", manyUsers(40)));
  const view = new TranscriptView({
    name: "w1",
    source: fake.source,
    tui: fakeTui(12),
    paint: PLAIN,
    keybindings: expandKeys,
    settings: settingsDefaults,
    fill: true,
  });
  const lines = () => strip(view.render(80));
  const emit = (label: string) => {
    const message = user(label);
    fake.emit("w1", event("message_start", { message }));
    fake.emit("w1", event("message_end", { message }));
  };
  assert.equal(lines().length, 12);
  assert.equal(lines()[0], "w1 · faux/faux-1 · waiting · /w/ws · live");

  emit("u40");
  assert.equal(lines().length, 12);
  assert.equal(lastText(lines().slice(1, -1)), "u40");

  view.handleInput(UP);
  const scrolled = lines();
  emit("u41");
  assert.deepEqual(lines(), scrolled);

  for (let step = 0; step < 100; step += 1) view.handleInput(PAGE_DOWN);
  emit("u42");
  assert.equal(lines().length, 12);
  assert.equal(lastText(lines().slice(1, -1)), "u42");
  view.dispose();
});

const wheel = (wheelDelta: number, type: "wheel" | "click" = "wheel") => ({
  type,
  button: "none" as const,
  x: 0,
  y: 0,
  screenX: 0,
  screenY: 0,
  width: 80,
  height: 12,
  shift: false,
  alt: false,
  ctrl: false,
  wheelDelta,
});

test("the mouse wheel scrolls the view like the arrow keys and resumes following at the bottom", () => {
  const { view } = openRows(toggleMessages(), 12);
  const following = body(view);
  assert.equal(lastText(following), "u29");

  assert.deepEqual(view.handleMouse(wheel(-3)), { handled: true });
  const wheeled = body(view);
  assert.notDeepEqual(wheeled, following);
  view.handleMouse(wheel(3));
  for (let step = 0; step < 3; step += 1) view.handleInput(UP);
  assert.deepEqual(body(view), wheeled);

  assert.equal(view.handleMouse(wheel(0)), undefined);
  assert.equal(view.handleMouse(wheel(-1, "click")), undefined);
  assert.deepEqual(body(view), wheeled);

  view.handleMouse(wheel(1000));
  assert.deepEqual(body(view), following);
  view.handleMouse(wheel(-1000));
  view.handleMouse(wheel(-1));
  const top = body(view);
  view.handleInput(UP);
  assert.deepEqual(body(view), top);
  view.dispose();
});

test("a pending edit row reads its preview from the worker's workspace, not the coordinator's cwd", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-edit-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const ws = path.join(base, "ws");
  const coord = path.join(base, "coord");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(ws);
  await mkdir(coord);
  await writeFile(path.join(ws, "a.ts"), "const a = 1;\n");

  const fake = fakeTranscripts(
    [
      member("coordinator"),
      member("w1", {
        workspaceRecord: {
          mode: "share",
          path: ws,
          managed: true,
          cleanupPending: false,
          repoRoot: base,
        },
      }),
    ],
    coord,
  );
  fake.setLive("w1", snapshot("s1", []));
  const tui = fakeTui();
  const view = new TranscriptView({
    name: "w1",
    source: fake.source,
    tui,
    paint: PLAIN,
    keybindings: expandKeys,
    settings: settingsDefaults,
  });
  const args = { path: "a.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] };
  fake.emit("w1", event("message_start", { message: assistant([]) }));
  fake.emit("w1", event("message_update", { message: assistant([call("edit", "e1", args)]) }));
  fake.emit(
    "w1",
    event("message_end", {
      message: assistant([call("edit", "e1", args)], { stopReason: "toolUse" }),
    }),
  );
  // The preview diff is read asynchronously, so wait on render requests until it shows (bounded).
  let lines = render(view.components());
  for (
    let attempt = 0;
    attempt < 20 && !lines.some((line) => line.includes("+1 const a = 2;"));
    attempt += 1
  ) {
    await Promise.race([
      tui.next().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    lines = render(view.components());
  }
  assert.ok(
    lines.some((line) => line.includes("-1 const a = 1;")),
    lines.join("\n"),
  );
  assert.ok(
    lines.some((line) => line.includes("+1 const a = 2;")),
    lines.join("\n"),
  );
  assert.ok(!lines.some((line) => line.includes("Could not edit file")));
  view.dispose();
});

test("a compaction rebuild waits for the view to be drawn instead of running inside the session's emit", () => {
  const { fake, view } = openView([user("before")]);
  const calls = fake.transcriptCalls();
  fake.setLive("w1", snapshot("s1", [compaction("Squashed"), user("after")]));
  fake.emit(
    "w1",
    event("compaction_end", {
      reason: "manual",
      aborted: false,
      willRetry: false,
      result: { summary: "Squashed", tokensBefore: 1000 },
    }),
  );
  assert.equal(fake.transcriptCalls(), calls);
  const lines = view.render(80);
  assert.equal(fake.transcriptCalls(), calls + 1);
  assert.ok(rowIndex([...lines], "after") >= 0);
  assert.equal(rowIndex([...lines], "before"), -1);
  view.dispose();
});

test("watch checks while a worker stays live in the same session copy none of its conversation", () => {
  const { fake, view } = openView(manyUsers(50));
  const calls = fake.transcriptCalls();
  view.check();
  view.check();
  view.check();
  assert.equal(fake.transcriptCalls(), calls);
  assert.equal(fake.observeCalls(), 1);
  view.dispose();
});

test("a saved file read from its end says earlier messages are not shown, without a count", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-swarm-transcript-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, dir);
  for (let index = 0; index < 400; index += 1) {
    manager.appendMessage({
      role: "user",
      content: `m${index} ${"x".repeat(2000)}`,
      timestamp: Date.now(),
    });
  }
  const fake = fakeTranscripts([
    member("coordinator"),
    member("w1", { state: "stopped", sessionFile: manager.getSessionFile() ?? null }),
  ]);
  const view = new TranscriptView({
    name: "w1",
    source: fake.source,
    tui: fakeTui(),
    paint: PLAIN,
    keybindings: expandKeys,
    settings: settingsDefaults,
  });
  await view.settled();
  assert.equal(plain(view.components()[0]).join("").trim(), "earlier messages not shown");
  view.dispose();
});
