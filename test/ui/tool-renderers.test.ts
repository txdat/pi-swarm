import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createPowerShellToolDefinition,
  createWriteToolDefinition,
  getLanguageFromPath,
  highlightCode,
  type Theme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { ToolRegistry } from "../../src/ui/tool-renderers.ts";
import { ensureTheme, fakeTui, nonBlank, strip } from "./transcript-fixture.ts";

ensureTheme();

interface Result {
  content: { type: string; text: string }[];
  details?: unknown;
  isError: boolean;
}

const ok = (output: string, details?: unknown): Result => ({
  content: [{ type: "text", text: output }],
  details,
  isError: false,
});

const row = (
  name: string,
  args: unknown,
  definition: ConstructorParameters<typeof ToolExecutionComponent>[4],
  result: Result | undefined,
  options: { expanded?: boolean; partial?: boolean; cwd?: string } = {},
): ToolExecutionComponent => {
  const component = new ToolExecutionComponent(
    name,
    "id1",
    args,
    {},
    definition,
    fakeTui(),
    options.cwd ?? "/w",
  );
  component.setArgsComplete();
  if (result !== undefined) component.updateResult(result, options.partial === true);
  component.setExpanded(options.expanded === true);
  return component;
};

const lines = (component: ToolExecutionComponent): string[] => [...component.render(80)];

test("built-in rows render exactly as Pi's own renderers, collapsed and expanded", () => {
  const registry = new ToolRegistry("/w");
  const fourteen = Array.from({ length: 14 }, (_, index) => `x${index}`).join("\n");
  const cases = [
    {
      name: "bash",
      args: { command: "ls", timeout: 5 },
      result: ok("a\nb\nc\nd\ne\nf\ng"),
      pi: createBashToolDefinition("/w"),
    },
    {
      name: "powershell",
      args: { command: "dir" },
      result: ok("x"),
      pi: createPowerShellToolDefinition("/w"),
    },
    {
      name: "edit",
      args: { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
      result: ok("ok", { diff: "-1 const a = 1;\n+1 const a = 2;" }),
      pi: createEditToolDefinition("/w"),
    },
    {
      name: "write",
      args: { path: "b.txt", content: fourteen },
      result: ok("wrote"),
      pi: createWriteToolDefinition("/w"),
    },
  ];
  for (const entry of cases) {
    for (const expanded of [false, true]) {
      const mine = lines(
        row(entry.name, entry.args, registry.renderersFor(entry.name), entry.result, { expanded }),
      );
      const pi = lines(row(entry.name, entry.args, entry.pi, entry.result, { expanded }));
      assert.deepEqual(mine, pi, `${entry.name} expanded=${expanded}`);
      for (const line of nonBlank(mine)) assert.ok(!line.startsWith("{"), line);
    }
  }
  const bash = cases[0];
  const collapsed = nonBlank(
    lines(row("bash", bash.args, registry.renderersFor("bash"), bash.result)),
  );
  assert.ok(collapsed.includes("g"));
  assert.ok(!collapsed.includes("a"));
  const expandedLines = nonBlank(
    lines(row("bash", bash.args, registry.renderersFor("bash"), bash.result, { expanded: true })),
  );
  assert.ok(expandedLines.includes("g") && expandedLines.includes("a"));
});

test("a tool without a pi-swarm renderer draws Pi's generic look", () => {
  const registry = new ToolRegistry("/w");
  assert.equal(registry.renderersFor("grep"), undefined);
  const args = { pattern: "x" };
  const mine = lines(row("grep", args, registry.renderersFor("grep"), ok("hit")));
  const generic = lines(row("grep", args, undefined, ok("hit")));
  assert.deepEqual(mine, generic);
  assert.ok(strip(mine).some((line) => line.includes('"pattern": "x"')));
});

/** A theme that writes every colour call out, so a test sees which token painted what. */
const echoTheme = {
  fg: (token: string, value: string) => `theme.fg("${token}", "${value}")`,
  bg: (_token: string, value: string) => value,
  bold: (value: string) => value,
  italic: (value: string) => value,
  underline: (value: string) => value,
} as unknown as Theme;

/** Renders one row through the registry's renderers directly, with `echoTheme`. */
const echoRow = (name: string, args: unknown, result: Result, cwd = "/w"): string => {
  const renderers = new ToolRegistry(cwd).renderersFor(name);
  assert.ok(renderers?.renderCall !== undefined && renderers.renderResult !== undefined);
  const context = {
    args,
    toolCallId: "id1",
    invalidate: () => undefined,
    lastComponent: undefined,
    state: {},
    cwd,
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: true,
    isError: result.isError,
    durationMs: undefined,
  };
  const call = renderers.renderCall(args, echoTheme, context as never);
  const out = renderers.renderResult(
    result as never,
    { expanded: false, isPartial: false },
    echoTheme,
    context as never,
  );
  return [...call.render(80), ...out.render(80)].join("\n");
};

const swarmRow = (
  name: string,
  args: unknown,
  result: Result | undefined,
  options: { expanded?: boolean; partial?: boolean } = {},
): string[] => {
  const registry = new ToolRegistry("/w");
  return lines(row(name, args, registry.renderersFor(name), result, options));
};

const text = (output: string, isError = false): Result => ({
  content: [{ type: "text", text: output }],
  isError,
});

test("post_message and read_board rows show their compact lines, with full text when expanded", () => {
  const post = { text: "done: parser\nmore detail" };
  assert.deepEqual(nonBlank(swarmRow("post_message", post, text("#12"))), [
    "post_message done: parser",
    "#12",
  ]);
  assert.deepEqual(nonBlank(swarmRow("post_message", post, text("#12"), { expanded: true })), [
    "post_message done: parser",
    "more detail",
    "#12",
  ]);

  const since = text("head: 12 | cursor: 9\n#8 w1: a\n#9 w2: b");
  assert.deepEqual(nonBlank(swarmRow("read_board", { since: 7 }, since)), [
    "read_board since #7",
    "head: 12 | cursor: 9",
  ]);
  assert.deepEqual(nonBlank(swarmRow("read_board", { since: 7 }, since, { expanded: true })), [
    "read_board since #7",
    "head: 12 | cursor: 9",
    "#8 w1: a",
    "#9 w2: b",
  ]);
  assert.deepEqual(
    nonBlank(
      swarmRow("read_board", { status: true }, text("title: Demo | killed: 0\nname  state …")),
    ),
    ["read_board status", "title: Demo | killed: 0"],
  );
  assert.deepEqual(
    nonBlank(
      swarmRow("read_board", { seqs: [3, 5] }, text("head: 12 | cursor: 5\n#3 w1: x\n#5 w1: y")),
    ),
    ["read_board seqs #3,#5", "head: 12 | cursor: 5"],
  );
  assert.deepEqual(nonBlank(swarmRow("read_board", {}, text("head: 12\n(no posts)"))), [
    "read_board",
    "head: 12",
  ]);
});

test("swarm_wait and swarm rows show their head line, failures in the error colour, partial results call-only", () => {
  assert.deepEqual(
    nonBlank(swarmRow("swarm_wait", { since: 9 }, text("parked (since=9, mentions_only=true)"))),
    ["swarm_wait since #9 (mentions only)", "parked"],
  );
  assert.deepEqual(
    nonBlank(
      swarmRow(
        "swarm_wait",
        { since: 9, mentions_only: false },
        text("head: 12 | cursor: 12\n#12 w2: hi"),
      ),
    ),
    ["swarm_wait since #9 (anything)", "head: 12 | cursor: 12"],
  );
  assert.deepEqual(
    nonBlank(
      swarmRow(
        "swarm",
        { action: "add", name: "w2", brief: "write docs" },
        text("added w2 (#13, inherit:/w)"),
      ),
    ),
    ["swarm add w2", "added w2 (#13, inherit:/w)"],
  );
  const status = text("title: Demo | killed: 0\nname  state  from …\nw1  waiting …");
  assert.deepEqual(nonBlank(swarmRow("swarm", { action: "status" }, status)), [
    "swarm status",
    "title: Demo | killed: 0",
  ]);
  assert.ok(
    nonBlank(swarmRow("swarm", { action: "status" }, status, { expanded: true })).includes(
      "w1  waiting …",
    ),
  );

  const failed = echoRow("swarm", { action: "kill" }, text("swarm(kill) needs a name", true));
  assert.ok(failed.includes('theme.fg("error", "swarm(kill) needs a name")'), failed);

  const partial = swarmRow("post_message", { text: "hi" }, text("#1"), { partial: true });
  assert.deepEqual(nonBlank(partial), ["post_message hi"]);
});

const readArgs = { path: "/w/src/a.ts", offset: 3, limit: 14 };
const codeLines = Array.from({ length: 14 }, (_, index) => `const l${index} = ${index};`);

test("the read row shows a path relative to the cwd, its range, 10 highlighted lines with an expand hint, and every line expanded", () => {
  const output = `${codeLines.join("\n")}\n`;
  const collapsed = swarmRow("read", readArgs, text(output));
  const plainCollapsed = nonBlank(collapsed);
  assert.deepEqual(plainCollapsed.slice(0, 11), ["read src/a.ts:3-16", ...codeLines.slice(0, 10)]);
  assert.equal(plainCollapsed.length, 12);
  assert.ok(plainCollapsed[11].startsWith("... (4 more lines,"));
  assert.ok(plainCollapsed[11].includes("to expand"));

  const highlighted = highlightCode(codeLines.join("\n"), getLanguageFromPath("a.ts"));
  assert.equal(getLanguageFromPath("a.ts"), "typescript");
  const rawCode = collapsed.filter((line) => strip([line])[0].includes("const l"));
  assert.equal(rawCode.length, 10);
  rawCode.forEach((line, index) => {
    assert.ok(line.includes(highlighted[index]), `line ${index} is not highlighted as Pi does`);
    assert.ok(line.includes("\x1b["));
  });

  const expanded = nonBlank(swarmRow("read", readArgs, text(output), { expanded: true }));
  assert.deepEqual(expanded, ["read src/a.ts:3-16", ...codeLines]);
});

test("the read row keeps an outside path, an offset-only range, an error as error colour, and only the call while partial", () => {
  const outside = nonBlank(
    swarmRow("read", { path: "/etc/hosts", offset: 5 }, text("127.0.0.1 localhost")),
  );
  assert.deepEqual(outside, ["read /etc/hosts:5", "127.0.0.1 localhost"]);

  const failedResult = text("ENOENT: no such file or directory", true);
  const failedPlain = nonBlank(swarmRow("read", { path: "src/b.ts" }, failedResult));
  assert.deepEqual(failedPlain, ["read src/b.ts", "ENOENT: no such file or directory"]);
  const failedRaw = echoRow("read", { path: "src/b.ts" }, failedResult);
  assert.ok(
    failedRaw.includes('theme.fg("error", "ENOENT: no such file or directory")'),
    failedRaw,
  );
  assert.ok(!failedPlain.some((line) => line.includes("to expand")));

  const partial = swarmRow("read", { path: "/w/c.ts" }, text("x"), { partial: true });
  assert.deepEqual(nonBlank(partial), ["read c.ts"]);
});

test("a collapsed read row highlights only the lines it shows, and an expanded one every line", () => {
  const big = Array.from({ length: 300 }, (_, index) => `const l${index} = ${index};`);
  const output = big.join("\n");
  const args = { path: "/w/src/a.ts" };
  const active = (globalThis as Record<symbol, { fg: (...a: unknown[]) => string }>)[
    Symbol.for("@earendil-works/pi-coding-agent:theme")
  ];
  assert.ok(active, "the global theme is initialised");
  const fg = mock.method(active, "fg");
  const collapsed = swarmRow("read", args, text(output));
  const collapsedCalls = fg.mock.callCount();
  fg.mock.resetCalls();
  const expanded = swarmRow("read", args, text(output), { expanded: true });
  const expandedCalls = fg.mock.callCount();
  fg.mock.restore();
  assert.ok(strip(collapsed).join("\n").includes("(290 more lines,"));
  assert.ok(expandedCalls > 0);
  assert.ok(
    collapsedCalls * 10 < expandedCalls,
    `collapsed used ${collapsedCalls} theme calls, expanded ${expandedCalls}`,
  );
  assert.ok(nonBlank(expanded).includes(big[299]));
});
