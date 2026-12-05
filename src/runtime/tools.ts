import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { BoardPost, ReadBoardResult, WaitResult } from "../board/board-store.ts";
import type { SwarmOrchestrator } from "./orchestrator.ts";
import type { WorkerRuntime } from "./worker-runtime.ts";

export interface WorkerToolBinding {
  caller: string;
  orchestrator: SwarmOrchestrator;
  runtime: WorkerRuntime;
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
  channels: Type.Optional(Type.Array(Type.String())),
  role: Type.Optional(Type.Union([Type.Literal("worker"), Type.Literal("monitor")])),
  n: Type.Optional(Type.Number()),
  tasks: Type.Optional(Type.Array(Type.String())),
  title: Type.Optional(Type.String()),
  all: Type.Optional(Type.Boolean()),
});

const postParameters = Type.Object({
  text: Type.String(),
  channel: Type.Optional(Type.String()),
});

const readParameters = Type.Object({
  since: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number()),
  seqs: Type.Optional(Type.Array(Type.Number())),
  channel: Type.Optional(Type.String()),
  status: Type.Optional(Type.Boolean()),
});

const waitParameters = Type.Object({
  since: Type.Number(),
  mentions_only: Type.Optional(Type.Boolean()),
});

const result = (value: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: typeof value === "string" ? value : JSON.stringify(value),
    },
  ],
  details: undefined,
});

/**
 * One post as a caller uses it: its place on the board, its author, its channel, and its text. The
 * stored `ts` and `mentions` are the board's own — it keeps them for its status table and its wake
 * routing — and a result lives in the caller's transcript, re-sent on every later turn, so both are
 * dropped rather than carried there.
 */
const postView = (post: BoardPost) => ({
  seq: post.seq,
  member: post.member,
  channel: post.channel,
  text: post.text,
});

/**
 * One read's result: the posts branch hands each post's four used fields in the same `kind`/`posts`
 * envelope, and the roster table is reported exactly as the board built it.
 */
const readView = (read: ReadBoardResult): unknown =>
  read.kind === "posts" ? { kind: "posts", posts: read.posts.map(postView) } : read;

/**
 * One wait's result: the unread posts are the same posts a read hands back and are narrowed the
 * same way, while the parked object carries no posts and stays the documented JSON.
 */
const waitView = (wait: WaitResult): unknown =>
  wait.status === "unread" ? { status: "unread", posts: wait.posts.map(postView) } : wait;

/**
 * The four tools a worker session receives through `customTools`. Each closes over the member the
 * session was spawned for, so a model can neither read nor act as another member; the coordinator
 * registration passes `"coordinator"` to this same factory.
 */
export const createWorkerTools = (binding: WorkerToolBinding): ToolDefinition[] => {
  const { caller, orchestrator, runtime } = binding;

  const swarm: ToolDefinition<typeof swarmParameters> = {
    name: "swarm",
    label: "Swarm",
    description:
      "Inspect or change the swarm: add workers or helpers, list members, list models, switch the model of yourself or a waiting member, kill a helper you added, or set the swarm title.",
    parameters: swarmParameters,
    execute: async (_toolCallId, params: Static<typeof swarmParameters>) => {
      switch (params.action) {
        case "add": {
          if (params.name === undefined) throw new Error("swarm(add) needs a name");
          return result(
            await orchestrator.add(caller, {
              name: params.name,
              ...(params.brief === undefined ? {} : { brief: params.brief }),
              ...(params.model === undefined ? {} : { model: params.model }),
              ...(params.workspace === undefined ? {} : { workspace: params.workspace }),
              ...(params.channels === undefined ? {} : { channels: params.channels }),
              ...(params.role === undefined ? {} : { role: params.role }),
              ...(params.n === undefined ? {} : { n: params.n }),
              ...(params.tasks === undefined ? {} : { tasks: params.tasks }),
              ...(params.fork === undefined ? {} : { fork: params.fork }),
            }),
          );
        }
        case "model":
          return result(
            await orchestrator.model(caller, {
              ...(params.name === undefined ? {} : { name: params.name }),
              ...(params.model === undefined ? {} : { model: params.model }),
            }),
          );
        case "kill":
          if (params.name === undefined) throw new Error("swarm(kill) needs a name");
          return result(await orchestrator.kill(caller, params.name));
        case "status":
          return result(await orchestrator.status(caller));
        case "models":
          return result(await orchestrator.models(caller, { all: params.all === true }));
        case "title":
          if (params.title === undefined) throw new Error("swarm(title) needs a title");
          return result(await orchestrator.title(caller, params.title));
      }
    },
  };

  const postMessage: ToolDefinition<typeof postParameters> = {
    name: "post_message",
    label: "Post Message",
    description:
      "Append a message to the shared board as the calling member. Mention @name, @all, or @coordinator to wake a parked member.",
    parameters: postParameters,
    execute: async (_toolCallId, params) =>
      result(await runtime.post(caller, params.text, params.channel)),
  };

  const readBoard: ToolDefinition<typeof readParameters> = {
    name: "read_board",
    label: "Read Board",
    description:
      "Read board posts visible to the calling member: the 10 newest visible posts when `since` is omitted, otherwise the oldest up to `limit` (default 10) visible posts after `since`, or exactly the posts `seqs` names; with status: true, the roster table instead. Pass `since` as the last `#seq` you saw, and do not read a post a wake already showed you: the wake line `#<seq> <member> in <channel>: <text>` already carries it.",
    parameters: readParameters,
    execute: async (_toolCallId, params) =>
      result(
        readView(
          runtime.read(caller, {
            ...(params.since === undefined ? {} : { since: params.since }),
            ...(params.limit === undefined ? {} : { limit: params.limit }),
            ...(params.seqs === undefined ? {} : { seqs: params.seqs }),
            ...(params.channel === undefined ? {} : { channel: params.channel }),
            ...(params.status === undefined ? {} : { status: params.status }),
          }),
        ),
      ),
  };

  const swarmWait: ToolDefinition<typeof waitParameters> = {
    name: "swarm_wait",
    label: "Swarm Wait",
    description:
      "Park until a post after `since` mentions this member (mentions_only, default true). Returns immediately with the unread posts or a parked status; never holds the turn open.",
    parameters: waitParameters,
    execute: async (_toolCallId, params) =>
      result(waitView(await runtime.wait(caller, params.since, params.mentions_only))),
  };

  return [swarm, postMessage, readBoard, swarmWait];
};
