import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createPowerShellToolDefinition,
  createWriteToolDefinition,
  getLanguageFromPath,
  highlightCode,
  keyHint,
  type Theme,
  type ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export type RowRenderers = NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[4]>;

interface RendererResult {
  content: { type: string; text?: string }[];
}

interface RendererContext {
  lastComponent: unknown;
  expanded: boolean;
  isError: boolean;
  cwd: string;
}

const READ_COLLAPSED_LINES = 10;

const resultText = (result: RendererResult): string =>
  result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");

const firstLine = (value: string): string => value.split("\n")[0] ?? "";

const firstNonEmptyLine = (value: string): string =>
  value.split("\n").find((line) => line.trim() !== "") ?? "";

const replaceTabs = (value: string): string => value.replace(/\t/g, "   ");

const textFor = (context: RendererContext): Text => {
  const last = context.lastComponent;
  return last instanceof Text ? last : new Text("", 0, 0);
};

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Call line plus, when expanded, the call's full body (a post's text or a brief). */
const swarmRenderers = (
  callLine: (args: Record<string, unknown>) => string,
  callBody: (args: Record<string, unknown>) => string | undefined,
  resultHead: (output: string) => string,
): ToolRenderers =>
  ({
    renderCall(rawArgs: unknown, theme: Theme, context: RendererContext) {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const body = context.expanded ? callBody(args) : undefined;
      const head = `${theme.fg("toolTitle", theme.bold(callLine(args)))}`;
      const text = textFor(context);
      text.setText(
        body === undefined || body === "" ? head : `${head}\n${theme.fg("toolOutput", body)}`,
      );
      return text;
    },
    renderResult(
      result: RendererResult,
      options: { expanded: boolean; isPartial: boolean },
      theme: Theme,
      context: RendererContext,
    ) {
      const text = textFor(context);
      if (options.isPartial) {
        text.setText("");
        return text;
      }
      const output = resultText(result);
      const shown = options.expanded
        ? output
        : context.isError
          ? firstLine(output)
          : resultHead(output);
      text.setText(context.isError ? theme.fg("error", shown) : theme.fg("toolOutput", shown));
      return text;
    },
  }) as unknown as ToolRenderers;

const postMessage = swarmRenderers(
  (args) => `post_message ${firstNonEmptyLine(str(args.text))}`.trimEnd(),
  (args) => str(args.text).split("\n").slice(1).join("\n").replace(/^\n+/, ""),
  firstLine,
);

const boardTarget = (args: Record<string, unknown>): string => {
  if (typeof args.since === "number") return ` since #${args.since}`;
  if (args.status === true) return " status";
  if (Array.isArray(args.seqs) && args.seqs.length > 0) {
    return ` seqs ${args.seqs.map((seq) => `#${String(seq)}`).join(",")}`;
  }
  return "";
};

const readBoard = swarmRenderers(
  (args) => `read_board${boardTarget(args)}`,
  () => undefined,
  firstLine,
);

const swarmWait = swarmRenderers(
  (args) => {
    const since = typeof args.since === "number" ? ` since #${args.since}` : "";
    return `swarm_wait${since} (${args.mentions_only === false ? "anything" : "mentions only"})`;
  },
  () => undefined,
  (output) => (output.startsWith("parked") ? "parked" : firstLine(output)),
);

const swarm = swarmRenderers(
  (args) => `swarm ${str(args.action)}${str(args.name) === "" ? "" : ` ${str(args.name)}`}`,
  (args) => str(args.brief) || undefined,
  firstLine,
);

const readRange = (args: Record<string, unknown>): string => {
  const offset = typeof args.offset === "number" ? args.offset : undefined;
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  if (offset === undefined && limit === undefined) return "";
  const start = offset ?? 1;
  return limit === undefined ? `:${start}` : `:${start}-${start + limit - 1}`;
};

/** The path relative to the row's cwd when it resolves inside it, else as the call gave it. */
const shownPath = (raw: string, cwd: string): string => {
  if (raw === "") return raw;
  const relative = path.relative(cwd, path.resolve(cwd, raw));
  const inside = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  return inside ? relative.split(path.sep).join("/") : raw;
};

const trimTrailingEmpty = (lines: string[]): string[] => {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end -= 1;
  return lines.slice(0, end);
};

const readRenderers = {
  renderCall(rawArgs: unknown, theme: Theme, context: RendererContext) {
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const shown = shownPath(str(args.file_path) || str(args.path), context.cwd);
    const text = textFor(context);
    text.setText(
      `${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", shown)}${theme.fg("warning", readRange(args))}`,
    );
    return text;
  },
  renderResult(
    result: RendererResult,
    options: { expanded: boolean; isPartial: boolean },
    theme: Theme,
    context: RendererContext & { args: unknown },
  ) {
    const text = textFor(context);
    if (options.isPartial) {
      text.setText("");
      return text;
    }
    const output = replaceTabs(resultText(result));
    if (context.isError) {
      text.setText(theme.fg("error", output));
      return text;
    }
    const args = (context.args ?? {}) as Record<string, unknown>;
    const raw = str(args.file_path) || str(args.path);
    const lang = raw === "" ? undefined : getLanguageFromPath(raw);
    const trimmed = trimTrailingEmpty(output.split("\n")).join("\n");
    const all = trimmed.split("\n");
    const limit = options.expanded ? all.length : READ_COLLAPSED_LINES;
    // Highlighting is a left-to-right pass, so a whole-line prefix colours exactly as it would in the
    // whole text; a collapsed row never pays for the lines it hides.
    const source = all.length > limit ? all.slice(0, limit).join("\n") : trimmed;
    const lines = lang === undefined ? source.split("\n") : highlightCode(source, lang);
    const shown = lines.map((line) => (lang === undefined ? theme.fg("toolOutput", line) : line));
    const remaining = all.length - limit;
    let body = shown.join("\n");
    if (remaining > 0) {
      body += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
    }
    text.setText(body);
    return text;
  },
} as unknown as ToolRenderers;

const OWN: Readonly<Record<string, ToolRenderers>> = {
  read: readRenderers,
  post_message: postMessage,
  read_board: readBoard,
  swarm_wait: swarmWait,
  swarm,
};

const PI_BUILT_INS = {
  bash: createBashToolDefinition,
  powershell: createPowerShellToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
} as const;

/**
 * Chooses how a transcript row draws each tool call. `bash`, `powershell`, `edit` and `write` use
 * Pi's own definitions, so their rows are Pi's exactly; `read` and the swarm tools use renderers
 * from this module; any other tool returns `undefined`, which gives Pi's generic look. A definition
 * carries the worker's cwd (a pending `edit` reads its preview from it), so a registry belongs to
 * one worker's view and builds each definition once.
 */
export class ToolRegistry {
  readonly #cwd: string;
  readonly #built = new Map<string, RowRenderers>();

  constructor(cwd: string) {
    this.#cwd = cwd;
  }

  renderersFor(toolName: string): RowRenderers | undefined {
    if (Object.hasOwn(OWN, toolName)) return OWN[toolName];
    if (!Object.hasOwn(PI_BUILT_INS, toolName)) return undefined;
    const cached = this.#built.get(toolName);
    if (cached !== undefined) return cached;
    const made = PI_BUILT_INS[toolName as keyof typeof PI_BUILT_INS](this.#cwd) as RowRenderers;
    this.#built.set(toolName, made);
    return made;
  }
}
