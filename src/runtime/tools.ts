import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
  type BoardPost,
  formatPostLine,
  type MemberTable,
  type PostReceipt,
  type ReadBoardInput,
  type RosterRow,
  type WaitResult,
} from "../board/board-store.ts";
import type { WorkspaceMode } from "../workspace/workspace-manager.ts";
import type { RosterState } from "./roster.ts";
import type { KilledWorker, SpawnedWorker } from "./worker-runtime.ts";

export interface SwarmAddInput {
  name: string;
  brief: string;
  model?: string;
  workspace?: WorkspaceMode;
  n?: number;
  tasks?: readonly string[];
  fork?: string;
}

export interface SwarmModelInput {
  name?: string;
  model?: string;
}

export interface SwarmModelResult {
  name: string;
  model: string;
  state: RosterState;
  switched: "coordinator" | "self" | "waiting" | "stopped";
}

export interface SwarmStatus extends MemberTable {
  title: string | null;
}

export interface SwarmModels {
  all: boolean;
  current: string | null;
  models: string[];
}

export interface AddFailedWorker {
  name: string;
  error: string;
}

export interface SwarmAddResult {
  members: SpawnedWorker[];
  failed?: AddFailedWorker[];
  skipped?: string[];
}

export interface SwarmActionHandler {
  add(caller: string, input: SwarmAddInput): Promise<SwarmAddResult>;
  kill(caller: string, name: string): Promise<{ killed: KilledWorker[] }>;
  model(caller: string, input: SwarmModelInput): Promise<SwarmModelResult>;
  status(caller: string): Promise<SwarmStatus>;
  models(caller: string, options?: { all?: boolean }): Promise<SwarmModels>;
  title(caller: string, title: string): Promise<{ title: string }>;
  post(caller: string, text: string): Promise<PostReceipt>;
  read(
    caller: string,
    input: Omit<ReadBoardInput, "member">,
  ): { kind: "posts"; head: number; cursor: number | null; posts: BoardPost[] };
  wait(caller: string, since: number, mentionsOnly?: boolean): WaitResult;
}

export interface WorkerToolBinding {
  caller: string;
  actions: SwarmActionHandler;
}

const swarmParameters = Type.Object({
  action: Type.Union([
    Type.Literal("add"),
    Type.Literal("status"),
    Type.Literal("models"),
    Type.Literal("model"),
    Type.Literal("kill"),
    Type.Literal("title"),
  ]),
  name: Type.Optional(Type.String()),
  brief: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  workspace: Type.Optional(
    Type.Union([Type.Literal("inherit"), Type.Literal("share"), Type.Literal("branch")]),
  ),
  fork: Type.Optional(Type.String()),
  n: Type.Optional(Type.Number()),
  tasks: Type.Optional(Type.Array(Type.String())),
  title: Type.Optional(Type.String()),
  all: Type.Optional(Type.Boolean()),
});

const postParameters = Type.Object({
  text: Type.String(),
});

const readParameters = Type.Object({
  since: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number()),
  seqs: Type.Optional(Type.Array(Type.Number())),
  status: Type.Optional(Type.Boolean()),
});

const waitParameters = Type.Object({
  since: Type.Number(),
  mentions_only: Type.Optional(Type.Boolean()),
});

const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
});

const formatPost = (receipt: PostReceipt): string =>
  receipt.warnings.length === 0
    ? `#${receipt.seq}`
    : `#${receipt.seq}\n${receipt.warnings.map((w) => `warn: ${w}`).join("\n")}`;

const formatPosts = (head: number, posts: readonly BoardPost[]): string => {
  if (posts.length === 0) return `head: ${head}\n(no posts)`;
  const cursor = posts[posts.length - 1].seq;
  return `head: ${head} | cursor: ${cursor}\n${posts.map(formatPostLine).join("\n")}`;
};

const STATUS_HEADERS = [
  "name",
  "state",
  "from",
  "model",
  "workspace",
  "park",
  "read",
  "lastPost",
] as const;

const statusCells = (m: RosterRow): string[] => {
  const from = m.spawner === null ? "-" : `${m.spawner}(d${m.depth})`;
  const model = m.model ?? "-";
  const ws = `${m.workspace.mode}:${m.workspace.path}`;
  const park =
    m.parkedOn === null
      ? "-"
      : `${m.parkedOn}(${m.parkedMode === "anything" ? "any" : "mentions"})`;
  const time = m.lastPostTs ? m.lastPostTs.slice(11, 16) : "";
  const last = m.lastPostSeq === 0 ? "-" : `#${m.lastPostSeq}${time ? `@${time}` : ""}`;
  return [m.name, m.state, from, model, ws, park, String(m.readSeq), last];
};

const formatAlignedRow = (cells: readonly string[], widths: readonly number[]): string =>
  cells
    .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index])))
    .join("  ");

export const formatStatusTable = (table: SwarmStatus): string => {
  const header = `title: ${table.title ?? "(none)"} | killed: ${table.killedCount}`;
  if (table.members.length === 0) return `${header}\n(no members)`;
  const rows = table.members.map(statusCells);
  const widths = STATUS_HEADERS.map((col, index) =>
    Math.max(col.length, ...rows.map((row) => row[index].length)),
  );
  return [
    header,
    formatAlignedRow(STATUS_HEADERS, widths),
    ...rows.map((row) => formatAlignedRow(row, widths)),
  ].join("\n");
};

const formatWait = (wait: WaitResult): string => {
  if (wait.status === "parked") {
    return wait.note === undefined
      ? `parked (since=${wait.since}, mentions_only=${wait.mentionsOnly})`
      : `parked (since=${wait.since}, mentions_only=${wait.mentionsOnly}) — ${wait.note}`;
  }
  const body = formatPosts(wait.head, wait.posts);
  if (wait.omitted === undefined || wait.omitted === 0) return body;
  const cursor = wait.posts[wait.posts.length - 1]?.seq ?? wait.head;
  const earliest = wait.posts[0]?.seq ?? cursor;
  return `${body}\n(${wait.omitted} older matching posts omitted; use read_board with since < ${earliest} for earlier posts or swarm_wait since=${cursor} to continue)`;
};

const formatAdded = (result: SwarmAddResult): string => {
  const seenWorkspaces = new Set<string>();
  return [
    ...result.members.flatMap((m) => {
      const wsKey = `${m.workspaceRecord.mode}:${m.workspaceRecord.path}`;
      const wsLabel = seenWorkspaces.has(wsKey) ? m.workspaceRecord.mode : wsKey;
      seenWorkspaces.add(wsKey);
      return [
        `added ${m.name} (#${m.briefSeq}, ${wsLabel})`,
        ...m.briefWarnings.map((w) => `warn: ${m.name}: ${w}`),
      ];
    }),
    ...(result.failed ?? []).map((f) => `failed ${f.name}: ${f.error}`),
    ...(result.skipped !== undefined && result.skipped.length > 0
      ? [`skipped ${result.skipped.join(", ")} (batch stopped after failure)`]
      : []),
  ].join("\n");
};

const formatKilled = (killed: readonly KilledWorker[]): string => {
  const head = `killed ${killed.map((k) => k.name).join(", ")}`;
  const pending = killed
    .filter((k) => k.workspace.status === "cleanup_pending")
    .map((k) => `warn: ${k.name}: workspace cleanup_pending`);
  return pending.length === 0 ? head : `${head}\n${pending.join("\n")}`;
};

export const createWorkerTools = (binding: WorkerToolBinding): ToolDefinition[] => {
  const { caller, actions } = binding;

  const swarm: ToolDefinition<typeof swarmParameters> = {
    name: "swarm",
    label: "Swarm",
    description: [
      "Manage swarm: `add` (requires `brief`; supports `n`, `tasks`, `workspace` `inherit`|`share`|`branch`, `fork`), `status`, `models`, `model` (omitted `name`/`model` defaults to caller), `kill` (worker or `<prefix>-1..k` group; deletes `share`/`branch` workspace), `title`.",
      "States: `spawning`, `working`, `waiting`, `stopped`, `killed`.",
      "Workers may run `status`, `models`, `add` (helpers up to maxDepth), and `model`/`kill` on self or helpers they added.",
    ].join(" "),
    parameters: swarmParameters,
    execute: async (_toolCallId, params: Static<typeof swarmParameters>) => {
      switch (params.action) {
        case "add": {
          if (params.name === undefined) throw new Error("swarm(add) needs a name");
          if (params.brief === undefined || params.brief.trim() === "") {
            throw new Error("swarm(add) needs a non-empty brief");
          }
          const added = await actions.add(caller, {
            name: params.name,
            brief: params.brief,
            ...(params.model === undefined ? {} : { model: params.model }),
            ...(params.workspace === undefined ? {} : { workspace: params.workspace }),
            ...(params.n === undefined ? {} : { n: params.n }),
            ...(params.tasks === undefined ? {} : { tasks: params.tasks }),
            ...(params.fork === undefined ? {} : { fork: params.fork }),
          });
          return textResult(formatAdded(added));
        }
        case "model": {
          const switched = await actions.model(caller, {
            ...(params.name === undefined ? {} : { name: params.name }),
            ...(params.model === undefined ? {} : { model: params.model }),
          });
          return textResult(
            `model ${switched.name}: ${switched.model} (${switched.state}, ${switched.switched})`,
          );
        }
        case "kill": {
          if (params.name === undefined) throw new Error("swarm(kill) needs a name");
          const res = await actions.kill(caller, params.name);
          return textResult(formatKilled(res.killed));
        }
        case "status":
          return textResult(formatStatusTable(await actions.status(caller)));
        case "models": {
          const res = await actions.models(caller, { all: params.all === true });
          return textResult(
            `current: ${res.current ?? "-"}${res.all ? " (all)" : ""}\n${res.models.join("\n") || "(no models)"}`,
          );
        }
        case "title": {
          if (params.title === undefined) throw new Error("swarm(title) needs a title");
          const res = await actions.title(caller, params.title);
          return textResult(`title: ${res.title}`);
        }
      }
    },
  };

  const postMessage: ToolDefinition<typeof postParameters> = {
    name: "post_message",
    label: "Post Message",
    description:
      "Post to the shared board as caller (max 2000 chars); @name, @<prefix>, or @all wakes matching members.",
    parameters: postParameters,
    execute: async (_toolCallId, params) =>
      textResult(formatPost(await actions.post(caller, params.text))),
  };

  const readBoard: ToolDefinition<typeof readParameters> = {
    name: "read_board",
    label: "Read Board",
    description:
      "Read board posts: 20 newest without `since`, up to `limit` (default 50) after `since` (pass `cursor` to page without skipping), or exact `seqs`; `status: true` returns the status table.",
    parameters: readParameters,
    execute: async (_toolCallId, params) => {
      if (params.status === true) {
        return textResult(formatStatusTable(await actions.status(caller)));
      }
      const res = actions.read(caller, {
        ...(params.since === undefined ? {} : { since: params.since }),
        ...(params.limit === undefined ? {} : { limit: params.limit }),
        ...(params.seqs === undefined ? {} : { seqs: params.seqs }),
      });
      return textResult(formatPosts(res.head, res.posts));
    },
  };

  const swarmWait: ToolDefinition<typeof waitParameters> = {
    name: "swarm_wait",
    label: "Swarm Wait",
    description:
      "Park on posts after `since` (`mentions_only` default true). Returns unread posts or parked status immediately.",
    parameters: waitParameters,
    execute: async (_toolCallId, params) =>
      textResult(formatWait(actions.wait(caller, params.since, params.mentions_only))),
  };

  return [swarm, postMessage, readBoard, swarmWait];
};
