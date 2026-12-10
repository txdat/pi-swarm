/**
 * Preview the `/swarm` overlay with fake data: no model, no swarm, no install.
 *
 *     pi -e ./scripts/preview-extension.ts
 *     /swarm-preview
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type AgentSessionEvent,
  type ExtensionAPI,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { BoardPost } from "../src/board/board-store.ts";
import type { RosterMember } from "../src/runtime/roster.ts";
import type { LiveTranscript, TranscriptMessage } from "../src/runtime/worker-runtime.ts";
import type { SwarmPanelSource } from "../src/ui/overview.ts";
import { SwarmPanel } from "../src/ui/panel.ts";
import type { PlanView } from "../src/ui/plan.ts";
import { transcriptSettings } from "../src/ui/transcript.ts";

const workdir = mkdtempSync(path.join(tmpdir(), "pi-swarm-preview-"));
const baseDir = path.join(workdir, "repo");

const member = (
  name: string,
  state: RosterMember["state"],
  model: string,
): RosterMember => ({
  name,
  status: state === "stopped" || state === "killed" ? state : "active",
  state,
  model,
  spawner: name === "coordinator" ? null : "coordinator",
  depth: name === "coordinator" ? 0 : 1,
  sessionFile: null,
  workspaceRecord: null,
  parkedOn: null,
  parkedMode: null,
});

const members: RosterMember[] = [
  member("coordinator", "waiting", "anthropic/claude-sonnet-4.5"),
  member("auditor", "working", "opencode-go/deepseek-v4.1-flash"),
  member("fixer", "working", "opencode-go/deepseek-v4.1-flash"),
  member("writer", "waiting", "opencode-go/deepseek-v4.1-flash"),
  member("scout", "stopped", "opencode-go/deepseek-v4.1-flash"),
  member("monitor", "waiting", "opencode-go/deepseek-v4.1-flash"),
];

const plan: PlanView = {
  goal: { title: "Ship the parser and its docs", line: "Grammar first, then the guide." },
  tasks: {
    auditor: "Audit split panes across states",
    fixer: "Put split panes in one card",
    writer: "Write the guide",
    coordinator: "Keep the board moving",
    scout: "Find stale fixtures",
    monitor: "Watch for stalls",
  },
  threads: [
    { id: "t1", title: "Split pane cards", goal: "Panes share one card.", tasks: ["auditor", "fixer"] },
    { id: "t2", title: "Docs", goal: "Docs match the pane.", tasks: ["writer"] },
    { id: "t3", title: "Hygiene", goal: "Fixtures stop drifting.", tasks: ["scout", "monitor"] },
  ],
};

const postedAt = (seq: number): string => new Date(Date.UTC(2025, 0, 1) + seq * 1_000).toISOString();

const posts: BoardPost[] = [
  {
    seq: 9,
    ts: postedAt(9),
    member: "scout",
    text: "three stale fixtures found",
    mentions: [],
  },
  {
    seq: 10,
    ts: postedAt(10),
    member: "auditor",
    text: "split pane baseline captured",
    mentions: [],
  },
  {
    seq: 11,
    ts: postedAt(11),
    member: "writer",
    text: "guide outline ready\nScreenshot: /tmp/swarm-preview.png | nested groups after the fix",
    mentions: [],
  },
];

const listeners = new Set<() => void>();

const userMessage = (text: string): TranscriptMessage => ({
  role: "user",
  content: text,
  timestamp: Date.now(),
});

const toolResult = (id: string, output: string): TranscriptMessage => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "bash",
  content: [{ type: "text", text: output }],
  isError: false,
  timestamp: Date.now(),
});

const history = (name: string): TranscriptMessage[] => [
  userMessage(`You are "${name}" (spawner: coordinator, workspace: inherit ${baseDir}).\n#1 coordinator: start`),
  fauxAssistantMessage(
    [
      fauxText("Looking at the repository first."),
      fauxToolCall("bash", { command: "ls src" }, { id: `${name}-1` }),
    ],
    { stopReason: "toolUse" },
  ),
  toolResult(`${name}-1`, "board\nruntime\nui"),
  fauxAssistantMessage("Found it. Waiting for the next mention."),
];

/** Live members stream: each tick adds a reply through the same events a real session emits. */
const liveMessages = new Map<string, TranscriptMessage[]>();
const observers = new Map<string, Set<(event: AgentSessionEvent) => void>>();
for (const entry of members) {
  if (entry.name === "coordinator" || entry.state === "stopped") continue;
  liveMessages.set(entry.name, history(entry.name));
}

/** A stopped member's saved session, written once through Pi's own SessionManager. */
const savedSession = (() => {
  const saved = SessionManager.create(baseDir, workdir);
  for (const message of history("scout")) saved.appendMessage(message as never);
  return saved.getSessionFile();
})();

const transcript = (name: string): LiveTranscript | undefined => {
  const messages = liveMessages.get(name);
  if (messages === undefined) return undefined;
  return {
    sessionId: `preview-${name}`,
    messages: [...messages],
    streaming: undefined,
    pendingToolCalls: new Set<string>(),
  };
};

const source: SwarmPanelSource = {
  title: () => "parser-docs",
  members: () => members,
  posts: (limit) => posts.slice(-limit),
  plan: async () => plan,
  planFile: path.join(workdir, "plan.json"),
  watch: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  baseDir,
  transcript,
  liveSessionId: (name) => (liveMessages.has(name) ? `preview-${name}` : undefined),
  observe: (name, listener) => {
    if (!liveMessages.has(name)) return undefined;
    const set = observers.get(name) ?? new Set();
    observers.set(name, set);
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  },
  sessionFile: (name) => (name === "scout" ? savedSession : undefined),
};

export default function previewCommand(pi: ExtensionAPI): void {
  pi.registerCommand("swarm-preview", {
    description: "Preview the /swarm overlay with fake data",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("the swarm preview needs interactive mode", "warning");
        return;
      }
      const ticker = setInterval(() => {
        const seq = (posts.at(-1)?.seq ?? 0) + 1;
        posts.push({
          seq,
          ts: postedAt(seq),
          member: seq % 2 === 0 ? "auditor" : "writer",
          text: `preview tick #${seq}: the overlay refreshes on the board signal`,
          mentions: [],
        });
        for (const [name, messages] of liveMessages) {
          const reply = fauxAssistantMessage(`preview reply #${seq}`);
          messages.push(reply);
          for (const listener of observers.get(name) ?? []) {
            listener({ type: "message_start", message: reply } as AgentSessionEvent);
            listener({ type: "message_end", message: reply } as AgentSessionEvent);
          }
        }
        for (const listener of listeners) listener();
      }, 4_000);
      try {
        await ctx.ui.custom(
          (tui, theme, keybindings, done) =>
            new SwarmPanel(source, {
              compact: false,
              fill: true,
              paint: theme,
              hyperlinks: true,
              tui,
              keybindings,
              settings: transcriptSettings(pi.getSettings()),
              done,
            }),
          {
            overlay: true,
            overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
          },
        );
      } finally {
        clearInterval(ticker);
      }
    },
  });
}
