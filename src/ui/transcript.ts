import {
  type AgentSessionEvent,
  AssistantMessageComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  matchesKey,
  Spacer,
  Text,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type { LiveTranscript, TranscriptMessage } from "../runtime/worker-runtime.ts";
import { type Paint, PLAIN, type TranscriptSource } from "./overview.ts";
import { ToolRegistry } from "./tool-renderers.ts";
import { MAX_MESSAGES, TranscriptFileReader } from "./transcript-source.ts";

export type MessageLabel = "brief" | "wake" | "model switch" | "monitor tick";

export interface TranscriptSettings {
  hideThinkingBlock: boolean;
  outputPad: number;
  codeBlockIndent: string;
  showImages: boolean;
  imageWidthCells: number;
}

export interface HistoryOptions {
  cwd: string;
  settings: TranscriptSettings;
  tui: TUI;
  paint?: Paint;
}

export interface TranscriptKeybindings {
  matches(data: string, id: string): boolean;
  getKeys(id: string): readonly string[];
}

/** The most messages a view keeps; a view left open on a busy worker must not grow without bound. */
const EXPAND_KEY = "app.tools.expand";
const FALLBACK_PAGE = 10;

const BRIEF_START = /^You are "/;
const MODEL_SWITCH = /^"[^"]+" switched your model to "[^"]+"\. Continue your unfinished work\.$/;
const WAKE_LINE = /^#\d+ \S+: /;
const WAKE_OMITTED = /^\(\d+ older matching posts omitted;/;

/**
 * The kind of user message pi-swarm itself sends, derived from its text so nothing extra is
 * persisted per dispatch. The brief is checked first: its second line is itself a `#<seq> <member>:`
 * line, which would otherwise read as a wake.
 */
export const messageLabel = (text: string): MessageLabel | undefined => {
  const first = text.split("\n")[0] ?? "";
  if (BRIEF_START.test(text) && first.includes('" (spawner: ')) return "brief";
  if (text.startsWith("[tick] ")) return "monitor tick";
  if (MODEL_SWITCH.test(text)) return "model switch";
  if (WAKE_LINE.test(first) || WAKE_OMITTED.test(first)) return "wake";
  return undefined;
};

interface RawSettings {
  hideThinkingBlock?: boolean;
  outputPad?: number;
  markdown?: { codeBlockIndent?: string };
  terminal?: { showImages?: boolean; imageWidthCells?: number };
}

/** Pi's display settings with Pi's own defaults, because `pi.getSettings()` returns raw values. */
export const transcriptSettings = (settings: unknown): TranscriptSettings => {
  const raw = (settings ?? {}) as RawSettings;
  const width = raw.terminal?.imageWidthCells;
  return {
    hideThinkingBlock: raw.hideThinkingBlock ?? false,
    outputPad: raw.outputPad === 0 ? 0 : 1,
    codeBlockIndent: raw.markdown?.codeBlockIndent ?? "  ",
    showImages: raw.terminal?.showImages ?? true,
    imageWidthCells: typeof width === "number" && Number.isFinite(width) ? width : 60,
  };
};

interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  details?: unknown;
  isError: boolean;
  durationMs?: number;
}

/** One message's components, kept together so the oldest message can be dropped whole. */
interface Group {
  components: Component[];
  rows: Map<string, ToolExecutionComponent>;
}

const userText = (message: TranscriptMessage): string => {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
};

const failureText = (message: TranscriptMessage): string | undefined => {
  if (message.role !== "assistant") return undefined;
  if (message.stopReason === "aborted") return "Operation aborted";
  if (message.stopReason === "error") return message.errorMessage || "Error";
  return undefined;
};

/**
 * The components for a worker's conversation, drawn the way Pi's main chat draws it: Pi's own
 * message components, one tool row per tool call with its result attached by call id. Components
 * are grouped per message so the 200-message cap drops the oldest message's components first.
 */
class TranscriptBody {
  readonly #options: HistoryOptions;
  readonly #registry: ToolRegistry;
  readonly #markdown: ReturnType<typeof getMarkdownTheme>;
  readonly #paint: Paint;
  #groups: Group[] = [];
  /** Earlier messages not drawn; `undefined` when there are some but their count is unknown. */
  #hidden: number | undefined = 0;
  #pending = new Map<string, ToolExecutionComponent>();
  #streaming: { group: Group; component: AssistantMessageComponent } | undefined;
  /** The snapshot's own message objects: events carrying one of them were already drawn. */
  #held = new Set<unknown>();
  #expanded = false;
  readonly #onDrop: ((dropped: readonly Component[]) => void) | undefined;

  constructor(options: HistoryOptions, onDrop?: (dropped: readonly Component[]) => void) {
    this.#options = options;
    this.#registry = new ToolRegistry(options.cwd);
    this.#markdown = {
      ...getMarkdownTheme(),
      codeBlockIndent: options.settings.codeBlockIndent,
    };
    this.#paint = options.paint ?? PLAIN;
    this.#onDrop = onDrop;
  }

  get streaming(): boolean {
    return this.#streaming !== undefined;
  }

  components(): Component[] {
    const notice: Component[] =
      this.#hidden === 0
        ? []
        : [
            new Text(
              this.#paint.fg(
                "dim",
                this.#hidden === undefined
                  ? "earlier messages not shown"
                  : `${this.#hidden} earlier messages not shown`,
              ),
              0,
              0,
            ),
          ];
    return [...notice, ...this.#groups.flatMap((group) => group.components)];
  }

  /**
   * Replaces everything with a snapshot, capping it at the last 200 messages. `earlier` counts
   * messages the source already left out (a saved file keeps only its newest ones); `undefined`
   * means some were left out but their count is unknown.
   */
  load(
    snapshot: Pick<LiveTranscript, "messages" | "streaming" | "pendingToolCalls">,
    earlier: number | undefined,
  ): void {
    this.#groups = [];
    this.#hidden = 0;
    this.#pending = new Map();
    this.#streaming = undefined;
    this.#held = new Set<unknown>(snapshot.messages);
    if (snapshot.streaming !== undefined) this.#held.add(snapshot.streaming);

    const list = [...snapshot.messages];
    if (snapshot.streaming !== undefined) list.push(snapshot.streaming);
    const cut = Math.max(0, list.length - MAX_MESSAGES);
    this.#hidden = earlier === undefined ? undefined : earlier + cut;
    for (const message of list.slice(cut)) {
      if (message === snapshot.streaming && message.role === "assistant") {
        this.#startStreaming(message);
      } else {
        this.#appendHistory(message);
      }
    }
    for (const [id, row] of this.#pending) {
      if (snapshot.pendingToolCalls.has(id)) row.markExecutionStarted();
    }
  }

  /** A snapshot taken after compaction: Pi draws the new summary after the messages following it. */
  loadAfterCompaction(snapshot: LiveTranscript): void {
    const [first, ...rest] = snapshot.messages;
    const messages =
      first !== undefined && first.role === "compactionSummary"
        ? [...rest, first]
        : snapshot.messages;
    this.load({ ...snapshot, messages }, 0);
  }

  setExpanded(expanded: boolean): void {
    this.#expanded = expanded;
    for (const component of this.#groups.flatMap((group) => group.components)) {
      if (
        component instanceof ToolExecutionComponent ||
        component instanceof CompactionSummaryMessageComponent ||
        component instanceof BranchSummaryMessageComponent ||
        component instanceof CustomMessageComponent
      ) {
        component.setExpanded(expanded);
      }
    }
  }

  get expanded(): boolean {
    return this.#expanded;
  }

  /** Applies one session event the way Pi's main chat does. Returns whether anything changed. */
  apply(event: AgentSessionEvent): boolean {
    switch (event.type) {
      case "message_start":
        return this.#messageStart(event.message);
      case "message_update":
        return this.#messageUpdate(event.message);
      case "message_end":
        return this.#messageEnd(event.message);
      case "tool_execution_start":
        return this.#toolStart(event);
      case "tool_execution_update":
        return this.#toolUpdate(event);
      case "tool_execution_end":
        return this.#toolEnd(event);
      case "agent_end":
        return this.#agentEnd();
      default:
        return false;
    }
  }

  #messageStart(message: TranscriptMessage): boolean {
    // Pi updates its state before it notifies subscribers, so a view opened in that gap holds the
    // message already and then receives its start and end; drawing it again would double it.
    if (this.#held.has(message)) return false;
    if (message.role === "user" || message.role === "custom") {
      this.#appendHistory(message);
      this.#capLive();
      return true;
    }
    if (message.role === "assistant") {
      this.#startStreaming(message);
      this.#capLive();
      return true;
    }
    return false;
  }

  #messageUpdate(message: TranscriptMessage): boolean {
    const streaming = this.#streaming;
    if (streaming === undefined || message.role !== "assistant") return false;
    streaming.component.updateContent(message, true);
    this.#syncRows(streaming.group, message);
    return true;
  }

  #messageEnd(message: TranscriptMessage): boolean {
    if (message.role === "user") return false;
    const streaming = this.#streaming;
    if (streaming !== undefined && message.role === "assistant") {
      this.#syncRows(streaming.group, message);
      const failure = failureText(message);
      streaming.component.updateContent(message, false);
      for (const [id, row] of streaming.group.rows) {
        if (failure !== undefined) {
          row.updateResult({ content: [{ type: "text", text: failure }], isError: true });
          this.#pending.delete(id);
        } else {
          row.setArgsComplete();
        }
      }
      this.#streaming = undefined;
      return true;
    }
    if (this.#held.has(message)) return false;
    if (message.role === "toolResult") {
      // Counts toward the cap; its result already reached the row through the execution events.
      this.#groups.push({ components: [], rows: new Map() });
      this.#capLive();
      return true;
    }
    return false;
  }

  #toolStart(event: Extract<AgentSessionEvent, { type: "tool_execution_start" }>): boolean {
    if (event.parentToolCallId) return false;
    let row = this.#pending.get(event.toolCallId);
    if (row === undefined) {
      row = this.#newRow(event.toolName, event.toolCallId, event.args);
      this.#lastGroup().components.push(row);
      this.#lastGroup().rows.set(event.toolCallId, row);
      this.#pending.set(event.toolCallId, row);
    }
    row.markExecutionStarted();
    return true;
  }

  #toolUpdate(event: Extract<AgentSessionEvent, { type: "tool_execution_update" }>): boolean {
    if (event.parentToolCallId) return false;
    const row = this.#pending.get(event.toolCallId);
    if (row === undefined) return false;
    row.updateResult({ ...(event.partialResult as ToolResultLike), isError: false }, true);
    return true;
  }

  #toolEnd(event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>): boolean {
    if (event.parentToolCallId) return false;
    const row = this.#pending.get(event.toolCallId);
    if (row === undefined) return false;
    row.updateResult({
      ...(event.result as ToolResultLike),
      isError: event.isError,
    });
    this.#pending.delete(event.toolCallId);
    return true;
  }

  #agentEnd(): boolean {
    const streaming = this.#streaming;
    this.#pending.clear();
    if (streaming === undefined) return false;
    this.#groups = this.#groups.filter((group) => group !== streaming.group);
    this.#streaming = undefined;
    return true;
  }

  #lastGroup(): Group {
    let group = this.#groups.at(-1);
    if (group === undefined) {
      group = { components: [], rows: new Map() };
      this.#groups.push(group);
    }
    return group;
  }

  #capLive(): void {
    while (this.#groups.length > MAX_MESSAGES) {
      const dropped = this.#groups.shift();
      if (dropped === undefined) return;
      for (const id of dropped.rows.keys()) this.#pending.delete(id);
      if (this.#hidden !== undefined) this.#hidden += 1;
      this.#onDrop?.(dropped.components);
    }
  }

  #hasContent(): boolean {
    return this.#groups.some((group) => group.components.length > 0);
  }

  #newRow(name: string, id: string, args: unknown): ToolExecutionComponent {
    const { settings } = this.#options;
    const row = new ToolExecutionComponent(
      name,
      id,
      args,
      {
        showImages: settings.showImages,
        imageWidthCells: settings.imageWidthCells,
        outputPad: settings.outputPad,
      },
      this.#registry.renderersFor(name),
      this.#options.tui,
      this.#options.cwd,
    );
    row.setExpanded(this.#expanded);
    return row;
  }

  #syncRows(group: Group, message: TranscriptMessage): void {
    if (message.role !== "assistant") return;
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const existing = group.rows.get(block.id);
      if (existing !== undefined) {
        existing.updateArgs(block.arguments);
        continue;
      }
      const row = this.#newRow(block.name, block.id, block.arguments);
      group.components.push(row);
      group.rows.set(block.id, row);
      this.#pending.set(block.id, row);
    }
  }

  #startStreaming(message: TranscriptMessage): void {
    if (message.role !== "assistant") return;
    const { settings } = this.#options;
    const component = new AssistantMessageComponent(
      undefined,
      settings.hideThinkingBlock,
      this.#markdown,
      undefined,
      settings.outputPad,
    );
    const group: Group = { components: [component], rows: new Map() };
    this.#groups.push(group);
    this.#streaming = { group, component };
    component.updateContent(message, true);
    this.#syncRows(group, message);
  }

  /** Draws one finished history message, as Pi's `renderSessionItems` does. */
  #appendHistory(message: TranscriptMessage): void {
    const { settings } = this.#options;
    const group: Group = { components: [], rows: new Map() };
    switch (message.role) {
      case "user": {
        const text = userText(message);
        if (text === "") break;
        if (this.#hasContent()) group.components.push(new Spacer(1));
        const label = messageLabel(text);
        if (label !== undefined) {
          group.components.push(new Text(this.#paint.fg("dim", label), 0, 0));
        }
        group.components.push(new UserMessageComponent(text, this.#markdown, settings.outputPad));
        break;
      }
      case "assistant": {
        group.components.push(
          new AssistantMessageComponent(
            message,
            settings.hideThinkingBlock,
            this.#markdown,
            undefined,
            settings.outputPad,
          ),
        );
        const failure = failureText(message);
        for (const block of message.content) {
          if (block.type !== "toolCall") continue;
          const row = this.#newRow(block.name, block.id, block.arguments);
          group.components.push(row);
          group.rows.set(block.id, row);
          if (failure !== undefined) {
            row.updateResult({ content: [{ type: "text", text: failure }], isError: true });
          } else {
            this.#pending.set(block.id, row);
          }
        }
        break;
      }
      case "toolResult": {
        const row = this.#pending.get(message.toolCallId);
        if (row !== undefined) {
          row.updateResult(message as unknown as ToolResultLike);
          this.#pending.delete(message.toolCallId);
        }
        break;
      }
      case "compactionSummary": {
        group.components.push(new Spacer(1));
        const component = new CompactionSummaryMessageComponent(
          message,
          this.#markdown,
          settings.outputPad,
        );
        component.setExpanded(this.#expanded);
        group.components.push(component);
        break;
      }
      case "branchSummary": {
        group.components.push(new Spacer(1));
        const component = new BranchSummaryMessageComponent(
          message,
          this.#markdown,
          settings.outputPad,
        );
        component.setExpanded(this.#expanded);
        group.components.push(component);
        break;
      }
      case "custom": {
        if (!message.display) break;
        const component = new CustomMessageComponent(
          message,
          undefined,
          this.#markdown,
          settings.outputPad,
        );
        component.setExpanded(this.#expanded);
        group.components.push(component);
        break;
      }
      default:
        break;
    }
    this.#groups.push(group);
  }
}

/** Components for a message list, Spacers and kind labels included. */
export const historyComponents = (
  messages: readonly TranscriptMessage[],
  options: HistoryOptions,
): Component[] => {
  const body = new TranscriptBody(options);
  body.load({ messages: [...messages], streaming: undefined, pendingToolCalls: new Set() }, 0);
  return body.components();
};

export interface TranscriptViewOptions {
  name: string;
  source: TranscriptSource;
  tui: TUI;
  paint: Paint;
  keybindings: TranscriptKeybindings;
  settings: TranscriptSettings;
  fill?: boolean;
}

/**
 * Read-only view of one worker's whole conversation. A live worker is read from memory through
 * `source.observe` and `source.transcript`; a stopped or killed one from its saved session file.
 * The view never prompts, aborts or writes: it only subscribes while it is open.
 */
export class TranscriptView implements Component {
  readonly #options: TranscriptViewOptions;
  readonly #reader = new TranscriptFileReader();
  #body: TranscriptBody;
  #cwd: string;
  #mode: "none" | "live" | "file" = "none";
  #sessionId: string | undefined;
  #expanded = false;
  #unsubscribe: (() => void) | undefined;
  #reason: string | undefined;
  #pendingRead: Promise<void> = Promise.resolve();
  #readToken = 0;
  #scroll = 0;
  #following = true;
  #width = 80;
  #disposed = false;
  /** A compaction asked for a rebuild, which runs at the next draw or key. */
  #rebuild = false;

  constructor(options: TranscriptViewOptions) {
    this.#options = options;
    this.#cwd = this.#workspace();
    this.#body = this.#newBody();
    this.check();
  }

  /** Resolves once a pending file read has landed. */
  settled(): Promise<void> {
    return this.#pendingRead;
  }

  components(): readonly Component[] {
    this.#applyRebuild();
    return this.#body.components();
  }

  #member() {
    return this.#options.source.members().find((entry) => entry.name === this.#options.name);
  }

  #workspace(): string {
    return this.#member()?.workspaceRecord?.path ?? this.#options.source.baseDir;
  }

  #newBody(): TranscriptBody {
    const body = new TranscriptBody(
      {
        cwd: this.#cwd,
        settings: this.#options.settings,
        tui: this.#options.tui,
        paint: this.#options.paint,
      },
      (dropped) => this.#onDrop(dropped),
    );
    return body;
  }

  /** Keeps a scrolled-up view still when the oldest message leaves the top. */
  #onDrop(dropped: readonly Component[]): void {
    if (this.#following) return;
    const height = dropped.reduce(
      (sum, component) => sum + component.render(this.#width).length,
      0,
    );
    this.#scroll = Math.max(0, this.#scroll - height);
  }

  /**
   * Re-checks where the worker's conversation comes from. Called synchronously on every watch
   * callback (never from the coalesced redraw), so no stop-and-revive pair can slip between two
   * checks: the runtime updates its live map before the roster, so the two always agree here.
   */
  check(): void {
    if (this.#disposed) return;
    const { name, source } = this.#options;
    // Only the session id is compared, so a check copies none of the conversation.
    const sessionId = source.liveSessionId(name);
    if (sessionId === undefined) {
      if (this.#mode !== "file") this.#switchToFile();
      return;
    }
    if (this.#mode === "live" && this.#sessionId === sessionId) return;
    this.#attach();
  }

  #detach(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }

  #attach(): void {
    this.#detach();
    const { name, source } = this.#options;
    // Subscribe first, then snapshot, in one synchronous step. That is not atomic with Pi's events
    // (state is reduced before subscribers hear), which is why the body skips events whose message
    // the snapshot already holds.
    const unsubscribe = source.observe(name, (event) => this.#onEvent(event));
    const snapshot = source.transcript(name);
    if (unsubscribe === undefined || snapshot === undefined) {
      unsubscribe?.();
      this.#switchToFile();
      return;
    }
    this.#readToken += 1;
    this.#rebuild = false;
    this.#unsubscribe = unsubscribe;
    this.#mode = "live";
    this.#sessionId = snapshot.sessionId;
    this.#reason = undefined;
    this.#cwd = this.#workspace();
    this.#body = this.#newBody();
    this.#body.setExpanded(this.#expanded);
    this.#body.load(snapshot, 0);
    this.#options.tui.requestRender();
  }

  #switchToFile(): void {
    this.#detach();
    this.#rebuild = false;
    this.#mode = "file";
    this.#sessionId = undefined;
    this.#readToken += 1;
    const token = this.#readToken;
    const { name, source } = this.#options;
    this.#pendingRead = this.#reader.read(source.sessionFile(name)).then((result) => {
      if (this.#disposed || token !== this.#readToken) return;
      this.#cwd = this.#workspace();
      try {
        const body = this.#newBody();
        body.setExpanded(this.#expanded);
        if (result.kind === "empty") {
          this.#reason = result.reason;
        } else {
          // A parseable file can still hold entries Pi's components cannot draw.
          body.load(
            { messages: result.messages, streaming: undefined, pendingToolCalls: new Set() },
            result.hidden,
          );
          this.#reason = undefined;
        }
        this.#body = body;
      } catch (error) {
        this.#body = this.#newBody();
        this.#reason = `no transcript (could not read session file: ${error instanceof Error ? error.message : String(error)})`;
      }
      this.#options.tui.requestRender();
    });
  }

  #onEvent(event: AgentSessionEvent): void {
    if (this.#disposed || this.#mode !== "live") return;
    if (event.type === "compaction_end") {
      if (event.result === undefined || event.result === null) return;
      // Rebuilt at the next draw, not here inside the session's emit. Events until then are
      // skipped: the snapshot taken at the rebuild already holds what they carry.
      this.#rebuild = true;
      this.#options.tui.requestRender();
      return;
    }
    if (this.#rebuild) return;
    if (this.#body.apply(event)) this.#options.tui.requestRender();
  }

  /** Runs a rebuild a compaction asked for, on the same subscription. */
  #applyRebuild(): void {
    if (!this.#rebuild) return;
    this.#rebuild = false;
    if (this.#disposed || this.#mode !== "live") return;
    const snapshot = this.#options.source.transcript(this.#options.name);
    if (snapshot === undefined) return;
    this.#body.loadAfterCompaction(snapshot);
    this.#sessionId = snapshot.sessionId;
  }

  #header(width: number): string {
    const { name, paint } = this.#options;
    const member = this.#member();
    const model = member?.model ?? "-";
    const state = member?.state ?? "gone";
    const origin = this.#mode === "live" ? "live" : "from file";
    const rest = ` · ${model} · ${state} · ${this.#workspace()} · ${origin}`;
    return truncateToWidth(`${paint.bold(name)}${paint.fg("dim", rest)}`, width);
  }

  #keybar(): string {
    const [key] = this.#options.keybindings.getKeys(EXPAND_KEY);
    const expand = key === undefined ? "" : ` · ${key} expand`;
    return this.#options.paint.fg("dim", `esc back · ↑↓ scroll · PgUp/PgDn page${expand}`);
  }

  #bodyLines(width: number): string[] {
    const lines = this.#body.components().flatMap((component) => [...component.render(width)]);
    if (lines.length > 0) return lines;
    return [this.#options.paint.fg("dim", this.#reason ?? "no messages yet")];
  }

  #viewport(): number {
    const rows = this.#options.tui.terminal?.rows;
    return rows === undefined ? Number.POSITIVE_INFINITY : Math.max(1, rows - 2);
  }

  render(width: number): readonly string[] {
    this.#applyRebuild();
    this.#width = width;
    const lines = this.#bodyLines(width);
    const height = Math.min(this.#viewport(), lines.length);
    const maxScroll = Math.max(0, lines.length - height);
    if (this.#following) this.#scroll = maxScroll;
    this.#scroll = Math.min(Math.max(0, this.#scroll), maxScroll);
    const visible = lines.slice(this.#scroll, this.#scroll + height);
    const rows = this.#options.tui.terminal?.rows;
    if (this.#options.fill === true && rows !== undefined) {
      while (visible.length < rows - 2) visible.push("");
    }
    return [this.#header(width), ...visible, this.#keybar()].map((line) =>
      truncateToWidth(line, width),
    );
  }

  #maxScroll(): number {
    const lines = this.#bodyLines(this.#width).length;
    return Math.max(0, lines - Math.min(this.#viewport(), lines));
  }

  #scrollBy(delta: number): void {
    const max = this.#maxScroll();
    const current = this.#following ? max : Math.min(this.#scroll, max);
    this.#scroll = Math.min(Math.max(0, current + delta), max);
    this.#following = this.#scroll >= max;
    this.#options.tui.requestRender();
  }

  #toggleExpanded(): void {
    const width = this.#width;
    const before = this.#body.components();
    let anchor: { component: Component; offset: number } | undefined;
    if (!this.#following) {
      let start = 0;
      for (const component of before) {
        const height = component.render(width).length;
        if (this.#scroll < start + height) {
          anchor = { component, offset: this.#scroll - start };
          break;
        }
        start += height;
      }
    }
    this.#expanded = !this.#expanded;
    this.#body.setExpanded(this.#expanded);
    if (anchor !== undefined) {
      let start = 0;
      for (const component of this.#body.components()) {
        const height = component.render(width).length;
        if (component === anchor.component) {
          this.#scroll = start + Math.min(anchor.offset, Math.max(0, height - 1));
          break;
        }
        start += height;
      }
    }
    this.#options.tui.requestRender();
  }

  handleInput(data: string): void {
    this.#applyRebuild();
    const rows = this.#options.tui.terminal?.rows;
    const page = rows === undefined ? FALLBACK_PAGE : Math.max(1, rows - 1);
    if (this.#options.keybindings.matches(data, EXPAND_KEY)) {
      this.#toggleExpanded();
    } else if (matchesKey(data, "up")) {
      this.#scrollBy(-1);
    } else if (matchesKey(data, "down")) {
      this.#scrollBy(1);
    } else if (matchesKey(data, "pageUp")) {
      this.#scrollBy(-page);
    } else if (matchesKey(data, "pageDown")) {
      this.#scrollBy(page);
    }
  }

  /** Wheel scrolling, which Pi delivers to an overlay only in its fullscreen mode with mouse capture. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.#applyRebuild();
    this.#scrollBy(event.wheelDelta);
    return { handled: true };
  }

  invalidate(): void {}

  dispose(): void {
    this.#disposed = true;
    this.#readToken += 1;
    this.#detach();
  }
}
