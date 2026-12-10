import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSessionEvent, initTheme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { RosterMember } from "../../src/runtime/roster.ts";
import type { LiveTranscript, TranscriptMessage } from "../../src/runtime/worker-runtime.ts";
import type { TranscriptSource } from "../../src/ui/overview.ts";

let themeReady = false;
export const ensureTheme = (): void => {
  if (themeReady) return;
  initTheme("dark", false);
  themeReady = true;
};

export const strip = (lines: readonly string[]): string[] => lines.map(stripVTControlCharacters);
export const plain = (component: Component, width = 80): string[] => strip(component.render(width));
export const nonBlank = (lines: readonly string[]): string[] =>
  strip(lines)
    .map((line) => line.trim())
    .filter((line) => line !== "");

export interface FakeTui {
  renders: () => number;
  /** Resolves on the next `requestRender`. */
  next: () => Promise<void>;
}

export const fakeTui = (rows = 24): TUI & FakeTui => {
  let renders = 0;
  let waiting: (() => void) | undefined;
  return {
    requestRender: () => {
      renders += 1;
      const pending = waiting;
      waiting = undefined;
      pending?.();
    },
    terminal: { rows, columns: 80 },
    renders: () => renders,
    next: () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no render was requested")), 2000);
        waiting = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
  } as unknown as TUI & FakeTui;
};

export const user = (text: string): TranscriptMessage => ({
  role: "user",
  content: text,
  timestamp: 1,
});

export const assistant = (
  blocks: Parameters<typeof fauxAssistantMessage>[0],
  options: Parameters<typeof fauxAssistantMessage>[1] = {},
): TranscriptMessage => fauxAssistantMessage(blocks, options);

export const text = fauxText;
export const thinking = fauxThinking;
export const call = (name: string, id: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxToolCall(name, args, { id });

export const toolResult = (
  toolCallId: string,
  output: string,
  toolName = "bash",
): TranscriptMessage => ({
  role: "toolResult",
  toolCallId,
  toolName,
  content: [{ type: "text", text: output }],
  isError: false,
  timestamp: 1,
});

export const compaction = (summary: string): TranscriptMessage => ({
  role: "compactionSummary",
  summary,
  tokensBefore: 1000,
  timestamp: 1,
});

export const member = (name: string, overrides: Partial<RosterMember> = {}): RosterMember => ({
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

export interface FakeTranscripts {
  source: TranscriptSource;
  /** Replace one member's live snapshot (`undefined` makes it not live). */
  setLive: (name: string, snapshot: LiveTranscript | undefined) => void;
  setMember: (next: RosterMember) => void;
  setFile: (name: string, file: string | undefined) => void;
  emit: (name: string, event: unknown) => void;
  transcriptCalls: () => number;
  observeCalls: () => number;
  unsubscribeCalls: () => number;
  active: () => number;
}

export const snapshot = (
  sessionId: string,
  messages: TranscriptMessage[],
  extra: Partial<LiveTranscript> = {},
): LiveTranscript => ({
  sessionId,
  messages,
  streaming: undefined,
  pendingToolCalls: new Set<string>(),
  ...extra,
});

/** A source whose members are live or not as the test says, counting every subscription. */
export const fakeTranscripts = (
  initial: readonly RosterMember[],
  baseDir = "/work",
): FakeTranscripts => {
  let members = [...initial];
  const live = new Map<string, LiveTranscript>();
  const files = new Map<string, string | undefined>();
  const listeners = new Map<string, Set<(event: AgentSessionEvent) => void>>();
  let observed = 0;
  let transcripts = 0;
  let unsubscribed = 0;
  let active = 0;
  const source: TranscriptSource = {
    members: () => members,
    baseDir,
    transcript: (name) => {
      transcripts += 1;
      return live.get(name);
    },
    liveSessionId: (name) => live.get(name)?.sessionId,
    observe: (name, listener) => {
      if (!live.has(name)) return undefined;
      observed += 1;
      active += 1;
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set);
      set.add(listener);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        unsubscribed += 1;
        active -= 1;
        set.delete(listener);
      };
    },
    sessionFile: (name) =>
      files.get(name) ?? members.find((m) => m.name === name)?.sessionFile ?? undefined,
  };
  return {
    source,
    setLive: (name, next) => {
      if (next === undefined) live.delete(name);
      else live.set(name, next);
    },
    setMember: (next) => {
      members = members.map((entry) => (entry.name === next.name ? next : entry));
    },
    setFile: (name, file) => {
      files.set(name, file);
    },
    emit: (name, event) => {
      for (const listener of [...(listeners.get(name) ?? [])]) {
        listener(event as AgentSessionEvent);
      }
    },
    transcriptCalls: () => transcripts,
    observeCalls: () => observed,
    unsubscribeCalls: () => unsubscribed,
    active: () => active,
  };
};

export const settingsDefaults = {
  hideThinkingBlock: false,
  outputPad: 1,
  codeBlockIndent: "  ",
  showImages: true,
  imageWidthCells: 60,
};

/** Keybindings where only `\x05` is `app.tools.expand`, shown as `ctrl+e`. */
export const expandKeys = {
  matches: (data: string, id: string): boolean => data === "\x05" && id === "app.tools.expand",
  getKeys: (id: string): string[] => (id === "app.tools.expand" ? ["ctrl+e"] : []),
};

export const manyUsers = (count: number, prefix = "u"): TranscriptMessage[] =>
  Array.from({ length: count }, (_, index) => user(`${prefix}${index}`));

export const lettersOutput = (from: string, count: number): string =>
  Array.from({ length: count }, (_, index) => String.fromCharCode(from.charCodeAt(0) + index)).join(
    "\n",
  );

export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
