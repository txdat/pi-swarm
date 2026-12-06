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
  ): { kind: "posts"; head: number; posts: BoardPost[] };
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

const formatPosts = (head: number, posts: readonly BoardPost[]): string =>
  posts.length === 0
    ? `head: ${head}\n(no posts)`
    : `head: ${head}\n${posts.map(formatPostLine).join("\n")}`;

const formatRow = (m: RosterRow): string => {
  const model = m.model ?? "-";
  const ws = `${m.workspace.mode}:${m.workspace.path}`;
  const park =
    m.parkedOn === null
      ? "-"
      : `${m.parkedOn}(${m.parkedMode === "anything" ? "any" : "mentions"})`;
  const time = m.lastPostTs ? m.lastPostTs.slice(11, 16) : "";
  const last = m.lastPostSeq === 0 ? "-" : `#${m.lastPostSeq}${time ? `@${time}` : ""}`;
  return `${m.name}  ${m.state}  ${model}  ${ws}  ${park}  ${m.readSeq}  ${last}`;
};

export const formatStatusTable = (table: SwarmStatus): string => {
  const header = `title: ${table.title ?? "(none)"} | killed: ${table.killedCount}`;
  if (table.members.length === 0) return `${header}\n(no members)`;
  return `${header}\nname  state  model  workspace  park  read  lastPost\n${table.members.map(formatRow).join("\n")}`;
};

const formatWait = (wait: WaitResult): string =>
  wait.status === "parked"
    ? wait.note === undefined
      ? `parked (since=${wait.since}, mentions_only=${wait.mentionsOnly})`
      : `parked (since=${wait.since}, mentions_only=${wait.mentionsOnly}) — ${wait.note}`
    : formatPosts(wait.head, wait.posts);

const formatAdded = (result: SwarmAddResult): string =>
  [
    ...result.members.flatMap((m) => [
      `added ${m.name} (#${m.briefSeq}, ${m.workspaceRecord.mode}:${m.workspaceRecord.path})`,
      ...m.briefWarnings.map((w) => `warn: ${m.name}: ${w}`),
    ]),
    ...(result.failed ?? []).map((f) => `failed ${f.name}: ${f.error}`),
    ...(result.skipped !== undefined && result.skipped.length > 0
      ? [`skipped ${result.skipped.join(", ")} (batch stopped after failure)`]
      : []),
  ].join("\n");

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
      "Manage the swarm (`add`, `status`, `models`, `model`, `kill`, `title`).",
      "States: `spawning`, `working`, `waiting` (parked/idle), `stopped` (revived on @mention), `killed` (gone).",
      "`add` requires non-empty `brief`; supports `n` copies (`<name>-1..n`), `tasks` slices, `workspace` (`inherit`|`share`|`branch`), and `fork`.",
      "`kill` removes a worker (or numbered `<name>-1..k` group) permanently and deletes its `share`/`branch` workspace.",
      "`model` switches `waiting`/`stopped` workers or self (omitted `name` = caller; omitted `model` = caller's model).",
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
      "Post a message to the shared board as the calling member. Mention @name, @<prefix>, or @all to wake matching members.",
    parameters: postParameters,
    execute: async (_toolCallId, params) =>
      textResult(formatPost(await actions.post(caller, params.text))),
  };

  const readBoard: ToolDefinition<typeof readParameters> = {
    name: "read_board",
    label: "Read Board",
    description:
      "Read board posts: the 20 newest posts when `since` is omitted, up to `limit` (default 50) posts after `since`, or exact `seqs`; with `status: true`, returns the status table. Pass `since` as the last `#seq` you saw, and do not re-read a post a wake `#<seq> <member>: <text>` already showed you.",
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
      "Park until a post after `since` mentions this member (mentions_only, default true). Returns immediately with unread posts or parked status; auto-parks mentions-only at turn end if omitted.",
    parameters: waitParameters,
    execute: async (_toolCallId, params) =>
      textResult(formatWait(actions.wait(caller, params.since, params.mentions_only))),
  };

  return [swarm, postMessage, readBoard, swarmWait];
};
