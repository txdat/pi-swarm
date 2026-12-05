/**
 * Preview the `/swarm` overlay with fake data: no model, no swarm, no install.
 *
 *     pi -e ./scripts/preview-extension.ts
 *     /swarm-preview
 *
 * The command mounts the real `SwarmPanel` through `ctx.ui.custom`, so what it draws is what the
 * extension draws, with your theme and your terminal: `up`/`down` select a worker, `enter` opens its
 * whole transcript, `esc` walks back and then closes, `k` arms a kill (the preview refuses it), and
 * `r` reloads. The fake swarm ticks a new board post every few seconds so the refresh path runs too.
 *
 * This is a development tool. `package.json` `files` ships only `dist`, `skills`, and the docs, so it
 * never reaches a published tarball.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { BoardPost } from "../src/board/board-store.ts";
import type { RosterMember } from "../src/runtime/roster.ts";
import { SwarmPanel } from "../src/ui/panel.ts";
import type { PlanView } from "../src/ui/plan.ts";
import type { SwarmPanelSource } from "../src/ui/overview.ts";

const workdir = mkdtempSync(path.join(tmpdir(), "pi-swarm-preview-"));
const baseDir = path.join(workdir, "repo");

/** One writer session file, so the preview block and the transcript view read the real parsers. */
const sessionFileWith = (texts: readonly string[]): string => {
  const manager = SessionManager.create(baseDir, path.join(workdir, "sessions"));
  for (const [index, text] of texts.entries()) {
    // The message union is discriminated, so each role gets its own literal: a widened `role` field
    // is what the union rejects. An assistant message carries the fields only its provider sets.
    const timestamp = Date.now();
    manager.appendMessage(
      index % 3 === 2
        ? fauxAssistantMessage(text, { timestamp })
        : { role: "user", content: text, timestamp },
    );
  }
  const file = manager.getSessionFile();
  if (file === undefined) throw new Error("the preview session has no file");
  return file;
};

const member = (
  name: string,
  role: RosterMember["role"],
  state: RosterMember["state"],
  model: string,
  sessionFile: string | null = null,
): RosterMember => ({
  name,
  role,
  state,
  model,
  channels: ["main"],
  spawner: role === "coordinator" ? null : "coordinator",
  depth: role === "coordinator" ? 0 : 1,
  sessionFile,
  workspaceRecord: null,
  parkedOn: null,
});

/**
 * One member's conversation in memory, the way a live worker's already is, so the preview draws both
 * transcript sources: the memory one and the writer's file.
 */
const auditorSession = SessionManager.inMemory(baseDir);
for (const [index, text] of [
  "audit the split panes across every state",
  "one state still draws no pane",
  "pane card fixed, re-auditing",
].entries()) {
  auditorSession.appendMessage(
    index === 2
      ? fauxAssistantMessage(text)
      : { role: "user", content: text, timestamp: Date.now() },
  );
}

const writerSession = sessionFileWith(
  Array.from({ length: 14 }, (_, index) =>
    index % 3 === 2
      ? `nested groups parse now (message ${index + 1}, second line)`
      : `take the next slice of the grammar (message ${index + 1})`,
  ),
);

const members: RosterMember[] = [
  member("coordinator", "coordinator", "working", "anthropic/claude-sonnet-4.5"),
  member("auditor", "worker", "working", "opencode-go/deepseek-v4.1-flash"),
  member("fixer", "worker", "working", "opencode-go/deepseek-v4.1-flash"),
  member("writer", "worker", "waiting", "opencode-go/deepseek-v4.1-flash", writerSession),
  member("scout", "worker", "stopped", "opencode-go/deepseek-v4.1-flash"),
  member("monitor", "monitor", "waiting", "opencode-go/deepseek-v4.1-flash"),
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

/**
 * The board stamps each post with an ISO time. The fake posts step a second per seq, so the preview's
 * timestamps stay ordered however many the ticker appends.
 */
const postedAt = (seq: number): string => new Date(Date.UTC(2025, 0, 1) + seq * 1_000).toISOString();

const posts: BoardPost[] = [
  {
    seq: 9,
    ts: postedAt(9),
    member: "scout",
    channel: "main",
    text: "three stale fixtures found",
    mentions: [],
  },
  {
    seq: 10,
    ts: postedAt(10),
    member: "auditor",
    channel: "main",
    text: "split pane baseline captured",
    mentions: [],
  },
  {
    seq: 11,
    ts: postedAt(11),
    member: "writer",
    channel: "docs",
    text: "guide outline ready\nScreenshot: /tmp/swarm-preview.png | nested groups after the fix",
    mentions: [],
  },
];

const source: SwarmPanelSource = {
  title: () => "parser-docs",
  members: () => members,
  posts: (limit) => posts.slice(-limit),
  plan: async () => plan,
  planFile: path.join(workdir, "plan.json"),
  transcript: (name) => {
    if (name === "auditor") return { kind: "live", entries: auditorSession };
    const file = members.find((entry) => entry.name === name)?.sessionFile ?? undefined;
    return file === undefined ? undefined : { kind: "file", file };
  },
  baseDir,
};

export default function previewCommand(pi: ExtensionAPI): void {
  pi.registerCommand("swarm-preview", {
    description: "Preview the /swarm overlay with fake data",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("the swarm preview needs interactive mode", "warning");
        return;
      }
      // A ticker so the preview exercises the refresh path: a new post arrives while it runs.
      const ticker = setInterval(() => {
        const seq = (posts.at(-1)?.seq ?? 0) + 1;
        posts.push({
          seq,
          ts: postedAt(seq),
          member: seq % 2 === 0 ? "auditor" : "writer",
          channel: "main",
          text: `preview tick #${seq}: the overlay refreshes on the board signal`,
          mentions: [],
        });
      }, 4_000);
      try {
        await ctx.ui.custom(
          (tui, theme, _keybindings, done) =>
            new SwarmPanel(source, {
              compact: false,
              fill: true,
              paint: theme,
              hyperlinks: true,
              tui,
              done,
              intervalMs: 1_000,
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
