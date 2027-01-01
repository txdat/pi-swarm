import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
  type BoardPost,
  capWarnings,
  formatChars,
  formatOmittedNotice,
  formatPostLine,
  isDonePost,
  MAX_DELIVERED_POST_CHARS,
  MAX_POST_CHARS,
  MAX_READ_POSTS,
  type MemberTable,
  type PostReceipt,
  type ReadBoardInput,
  type RosterRow,
  type WaitResult,
} from "../board/board-store.ts";
import type { WorkspaceMode } from "../workspace/workspace-manager.ts";
import { clipText, isMonitorName, MAX_BATCH_WORKERS, MAX_NAME_LENGTH } from "./names.ts";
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
  ): { kind: "posts"; head: number; cursor: number | null; posts: BoardPost[]; notice?: string };
  wait(
    caller: string,
    since: number | undefined,
    mentionsOnly?: boolean,
    from?: readonly string[],
  ): WaitResult;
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
  name: Type.Optional(
    Type.String({ description: `lowercase a-z, 0-9, _ or -; at most ${MAX_NAME_LENGTH} chars` }),
  ),
  brief: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  workspace: Type.Optional(
    Type.Union([Type.Literal("inherit"), Type.Literal("share"), Type.Literal("branch")]),
  ),
  fork: Type.Optional(Type.String()),
  n: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_BATCH_WORKERS })),
  tasks: Type.Optional(Type.Array(Type.String(), { maxItems: MAX_BATCH_WORKERS })),
  title: Type.Optional(Type.String()),
  all: Type.Optional(Type.Boolean()),
});

const postParameters = Type.Object({
  text: Type.String(),
});

const readParameters = Type.Object({
  since: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number({ maximum: MAX_READ_POSTS })),
  seqs: Type.Optional(Type.Array(Type.Number(), { maxItems: MAX_READ_POSTS })),
  status: Type.Optional(Type.Boolean()),
  addressed_only: Type.Optional(Type.Boolean()),
});

const waitParameters = Type.Object({
  since: Type.Optional(Type.Number()),
  mentions_only: Type.Optional(Type.Boolean()),
  from: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_READ_POSTS }),
  ),
});

const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
});

const formatPost = (receipt: PostReceipt): string => {
  const warnings = capWarnings(receipt.warnings);
  return warnings.length === 0
    ? `#${receipt.seq}`
    : `#${receipt.seq}\n${warnings.map((w) => `warn: ${w}`).join("\n")}`;
};

const summarizeNames = (names: readonly string[], limit = 20): string => {
  const shown = names.slice(0, limit).join(", ");
  const more = names.length - limit;
  return more > 0 ? `${shown} … (+${more} more)` : shown;
};

const formatPosts = (head: number, posts: readonly BoardPost[]): string => {
  if (posts.length === 0) return `head: ${head}\n(no posts)`;
  const cursor = posts[posts.length - 1].seq;
  return `head: ${head} | cursor: ${cursor}\n${posts.map(formatPostLine).join("\n")}`;
};

const formatElapsed = (sinceMs: number | undefined, nowMs = Date.now()): string => {
  if (sinceMs === undefined) return "-";
  const seconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

const formatRow = (m: RosterRow): string => {
  const from = m.spawner === null ? "-" : `${m.spawner}(d${m.depth})`;
  const model = m.model ?? "-";
  const ws = `${m.workspace.mode}:${m.workspace.path}`;
  const park =
    m.parkedOn === null
      ? "-"
      : `${m.parkedOn}(${m.parkedMode === "anything" ? "any" : "mentions"})`;
  const time = m.lastPostTs ? m.lastPostTs.slice(11, 16) : "";
  const last = m.lastPostSeq === 0 ? "-" : `#${m.lastPostSeq}${time ? `@${time}` : ""}`;
  const active = formatElapsed(m.lastActivityAt);
  return `${m.name}  ${m.state}  ${from}  ${model}  ${ws}  ${park}  ${m.readSeq}  ${last}  ${active}`;
};

export const MAX_STATUS_ROWS = 40;
/** Model refs one `swarm(models)` result lists; a host can know thousands. */
export const MAX_MODELS_LISTED = 100;
/** Model refs an unknown-model error suggests. */
export const MAX_MODELS_SUGGESTED = 20;

/** The first `limit` refs and a count of the rest, so a long model list stays bounded. */
export const listModels = (models: readonly string[], limit: number, separator: string): string => {
  const shown = models.slice(0, limit).join(separator);
  const more = models.length - limit;
  return more > 0 ? `${shown}${separator}… (${more} more)` : shown;
};

export const formatStatusTable = (table: SwarmStatus): string => {
  const header = `title: ${table.title ?? "(none)"} | killed: ${table.killedCount}`;
  if (table.members.length === 0) return `${header}\n(no members)`;
  // Over the cap, `stopped` rows are the ones dropped: live members are never hidden behind them.
  const ordered =
    table.members.length > MAX_STATUS_ROWS
      ? [...table.members].sort(
          (left, right) => Number(left.state === "stopped") - Number(right.state === "stopped"),
        )
      : table.members;
  const rows = ordered.slice(0, MAX_STATUS_ROWS).map(formatRow);
  if (ordered.length > rows.length) rows.push(`… (${ordered.length - rows.length} more)`);
  return `${header}\nname  state  from  model  workspace  park  read  lastPost  active\n${rows.join("\n")}`;
};

const formatWait = (wait: WaitResult): string => {
  if (wait.status === "parked") {
    const fromPart =
      wait.from !== undefined && wait.from.length > 0
        ? `, from=${summarizeNames(wait.from, 10)}`
        : "";
    const base = `parked (since=${wait.since}, mentions_only=${wait.mentionsOnly}${fromPart})`;
    return wait.note === undefined ? base : `${base} — ${wait.note}`;
  }
  const body = formatPosts(wait.head, wait.posts);
  if (wait.omitted === undefined || wait.omitted === 0) return body;
  const earliest = wait.posts[0]?.seq ?? wait.head;
  return `${body}\n${formatOmittedNotice(wait.omitted, earliest)}`;
};

const formatAdded = (result: SwarmAddResult): string => {
  const seenWorkspaces = new Set<string>();
  const failed = (result.failed ?? []).map((f) => `failed ${f.name}: ${clipText(f.error, 300)}`);
  const failedLines = failed.slice(0, 8);
  if (failed.length > failedLines.length) {
    failedLines.push(`… and ${failed.length - failedLines.length} more failed`);
  }
  return [
    ...result.members.flatMap((m) => {
      const wsKey = `${m.workspaceRecord.mode}:${m.workspaceRecord.path}`;
      const wsLabel = seenWorkspaces.has(wsKey) ? m.workspaceRecord.mode : wsKey;
      seenWorkspaces.add(wsKey);
      return [
        `added ${m.name} (#${m.briefSeq}, ${wsLabel})`,
        ...capWarnings(m.briefWarnings).map((w) => `warn: ${m.name}: ${w}`),
      ];
    }),
    ...failedLines,
    ...(result.skipped !== undefined && result.skipped.length > 0
      ? [
          `skipped ${summarizeNames(result.skipped, 20)} (batch stopped${result.failed === undefined ? "" : " after failure"})`,
        ]
      : []),
  ].join("\n");
};

const formatKilled = (killed: readonly KilledWorker[]): string => {
  const names = new Set(killed.map((k) => k.name));
  const warnings = capWarnings(
    killed.flatMap((k) => {
      const orphans = (k.orphans ?? []).filter((name) => !names.has(name));
      return [
        ...(k.workspace.status === "cleanup_pending"
          ? [`${k.name}: workspace cleanup_pending`]
          : []),
        ...(orphans.length > 0
          ? [`${k.name} left helpers ${summarizeNames(orphans, 10)} (kill them by name)`]
          : []),
      ];
    }),
  ).map((warning) => `warn: ${warning}`);
  return [`killed ${summarizeNames([...names], 20)}`, ...warnings].join("\n");
};

export const createWorkerTools = (binding: WorkerToolBinding): ToolDefinition[] => {
  const { caller, actions } = binding;

  const swarm: ToolDefinition<typeof swarmParameters> = {
    name: "swarm",
    label: "Swarm",
    description: [
      "Manage swarm: `add` (requires `brief`; supports `n`, `tasks`, `workspace` `inherit`|`share`|`branch`, `fork`), `status`, `models`, `model` (omitted `name`/`model` defaults to caller; `model` is `[provider/]id[:<thinking>]`), `kill` (worker or `<prefix>-1..k` group; deletes `share`/`branch` workspace), `title`.",
      "States: `spawning`, `working`, `waiting`, `stopped`, `killed`.",
      "Workers may run `status`, `models`, `add` (helpers up to maxDepth), and `model`/`kill` on self or helpers they added.",
    ].join(" "),
    parameters: swarmParameters,
    execute: async (_toolCallId, params: Static<typeof swarmParameters>) => {
      switch (params.action) {
        case "add": {
          if (params.name === undefined) throw new Error("swarm(add) needs a name");
          if (params.brief === undefined || params.brief.trim() === "") {
            throw new Error(`swarm(add) for "${clipText(params.name)}" needs a non-empty brief`);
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
            `current: ${res.current ?? "-"}${res.all ? " (all)" : ""}\n${listModels(res.models, MAX_MODELS_LISTED, "\n") || "(no models)"}`,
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
    description: `Post to the shared board as caller; text over ${formatChars(MAX_POST_CHARS)} chars is saved to a note and the board shows \`@<names> read <path>\` (a note up to ${formatChars(MAX_DELIVERED_POST_CHARS)} chars reaches a member it names, or a spawner via \`[done]\`, whole). @name, @<prefix>, or @all wakes matching members.`,
    parameters: postParameters,
    execute: async (_toolCallId, params) => {
      const receipt = await actions.post(caller, params.text);
      const result = textResult(formatPost(receipt));
      // A warning needs a next turn to fix; otherwise a standalone [done] ends the worker's run.
      const workerDone =
        caller !== "coordinator" &&
        !isMonitorName(caller) &&
        isDonePost(params.text) &&
        receipt.warnings.length === 0;
      return workerDone ? { ...result, terminate: true } : result;
    },
  };

  const readBoard: ToolDefinition<typeof readParameters> = {
    name: "read_board",
    label: "Read Board",
    description:
      "Read board posts: 20 newest without `since` (after your spawn seq for workers), up to `limit` (default 50) after `since` (pass `cursor` to page without skipping), or exact `seqs`; `addressed_only: true` filters to posts addressing you; `status: true` returns the status table.",
    parameters: readParameters,
    execute: async (_toolCallId, params) => {
      if (params.status === true) {
        return textResult(formatStatusTable(await actions.status(caller)));
      }
      const res = actions.read(caller, {
        ...(params.since === undefined ? {} : { since: params.since }),
        ...(params.limit === undefined ? {} : { limit: params.limit }),
        ...(params.seqs === undefined ? {} : { seqs: params.seqs }),
        ...(params.addressed_only === undefined ? {} : { addressedOnly: params.addressed_only }),
      });
      const body = formatPosts(res.head, res.posts);
      return textResult(res.notice === undefined ? body : `${body}\n${res.notice}`);
    },
  };

  const swarmWait: ToolDefinition<typeof waitParameters> = {
    name: "swarm_wait",
    label: "Swarm Wait",
    description:
      "Park on posts after your read cursor, or after `since` if it is later (`mentions_only` default true, or false when `from` is set to wait on specific members); never returns posts you already read (re-read with `read_board`). Returns unread posts or parked status immediately. Parking ends your turn with no further turn after it, so put any text you need to send in the same message before this call. Call it last and alone: no other tool call in the batch, though text before it is fine (never `sleep`).",
    parameters: waitParameters,
    execute: async (_toolCallId, params) => {
      const wait = actions.wait(caller, params.since, params.mentions_only, params.from);
      const result = textResult(formatWait(wait));
      // Parked means nothing is left to do: end the run here instead of paying for one more model
      // turn. Pi ignores this when another tool call in the same batch still needs an answer.
      return wait.status === "parked" ? { ...result, terminate: true } : result;
    },
  };

  return [swarm, postMessage, readBoard, swarmWait];
};
