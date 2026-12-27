import { mkdir, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ModelRuntime, UsageRecord } from "@earendil-works/pi-coding-agent";
import { type BoardPost, BoardStore, detail } from "../board/board-store.ts";
import {
  type AcpAgentRegistry,
  acpAgentOfModelRef,
  mergeAcpAgents,
  parseAcpModelRef,
} from "../runtime/acp-registry.ts";
import { authorize, DEFAULT_MAX_DEPTH, type SwarmAction } from "../runtime/authorization.ts";
import {
  clipText,
  expandNames,
  groupMembers,
  isMonitorName,
  MAX_BATCH_WORKERS,
  taskNames,
} from "../runtime/names.ts";
import { type RosterMember, RosterStore } from "../runtime/roster.ts";
import {
  type AddFailedWorker,
  createWorkerTools,
  listModels,
  MAX_MODELS_SUGGESTED,
  type SwarmActionHandler,
  type SwarmAddInput,
  type SwarmAddResult,
  type SwarmModelInput,
  type SwarmModelResult,
  type SwarmModels,
  type SwarmStatus,
} from "../runtime/tools.ts";
import {
  DEFAULT_MAX_LIVE_WORKERS,
  type KilledWorker,
  liveWorkerCount,
  type SessionFactory,
  type SpawnBriefOrder,
  type SpawnedWorker,
  WorkerRuntime,
} from "../runtime/worker-runtime.ts";
import {
  resolveModelRef,
  type WorkerContextFiles,
  type WorkerExtensions,
  type WorkerSkills,
  type WorkerThinkingLevel,
} from "../runtime/worker-session.ts";
import { exists, WorkspaceManager } from "../workspace/workspace-manager.ts";
import { StallWatchdog, type WatchdogScheduler } from "./watchdog.ts";

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000;
export const SPAWN_CONCURRENCY = 4;

const COORDINATOR = "coordinator";
const SWARM_DIR = "swarm";
const SAFE_ID = /[^A-Za-z0-9_-]/g;
const OWNER_FILE = /^owner\.(\d+)\.json$/;
const HELD_SYMBOL = Symbol.for("pi-swarm.heldSwarmDirs");

export interface ModelRef {
  provider: string;
  id: string;
}

export interface SwarmSessionOptions {
  agentDir: string;
  cwd: string;
  sessionId: string;
  coordinatorSessionFile?: () => string | undefined;
  availableModels: () => readonly ModelRef[];
  allModels: () => readonly ModelRef[];
  scopedModels: () => readonly ModelRef[];
  coordinatorModel: string | null;
  maxLiveWorkers?: number;
  setCoordinatorModel: (ref: string) => Promise<boolean>;
  modelRuntime?: ModelRuntime;
  createSession?: SessionFactory;
  workerExtensions?: WorkerExtensions;
  workerSkills?: WorkerSkills;
  workerContextFiles?: WorkerContextFiles;
  workerThinkingLevel?: WorkerThinkingLevel;
  acpAgents?: AcpAgentRegistry;
  watchdogIntervalMs?: number;
  watchdogScheduler?: WatchdogScheduler;
  shutdownTimeoutMs: number;
  recordUsage?: (record: UsageRecord) => void;
  notify: (message: string, type: "info" | "warning" | "error") => void;
  wakeCoordinator: (posts: readonly BoardPost[], omitted?: number, mentionsOnly?: boolean) => void;
  endCoordinatorCatchUp?: () => void;
}

export const swarmDirFor = (agentDir: string, sessionId: string): string =>
  path.join(agentDir, SWARM_DIR, sessionId.replace(SAFE_ID, "_"));

const boardMember = (member: RosterMember, coordinatorCwd: string) => ({
  name: member.name,
  state: member.state,
  model: member.model,
  workspace: {
    mode: member.workspaceRecord?.mode ?? ("inherit" as const),
    path: member.workspaceRecord?.path ?? coordinatorCwd,
  },
  spawner: member.spawner,
  depth: member.depth,
  ...(member.spawnSeq === undefined ? {} : { spawnSeq: member.spawnSeq }),
});

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Takes the single-owner claim on a swarm directory: two writers would append duplicate board
 * `seq`s and overwrite each other's roster. Returns the release.
 *
 * Each process writes its own `owner.<pid>.json` and only then looks for others, so of two
 * claimants the later one to look always sees the other and both can never win (simultaneous
 * opens may both be refused). A live process's claim is never removed by anyone else.
 */
async function claimSwarmDir(swarmDir: string): Promise<() => Promise<void>> {
  // On `globalThis` so it survives Pi re-evaluating this module.
  const scope = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  scope[HELD_SYMBOL] ??= new Set();
  const held = scope[HELD_SYMBOL];
  const file = path.join(swarmDir, `owner.${process.pid}.json`);
  const taken = (pid: number): Error =>
    new Error(`this session's swarm is already open in process ${pid} (${swarmDir})`);
  if (held.has(file)) throw taken(process.pid);
  held.add(file);
  try {
    await mkdir(swarmDir, { recursive: true });
    await writeFile(file, "");
    for (const name of await readdir(swarmDir)) {
      const pid = Number(OWNER_FILE.exec(name)?.[1] ?? 0);
      if (pid === 0 || pid === process.pid) continue;
      if (isRunning(pid)) throw taken(pid);
      await rm(path.join(swarmDir, name), { force: true });
    }
  } catch (error) {
    await rm(file, { force: true }).catch(() => undefined);
    held.delete(file);
    throw error;
  }
  return async () => {
    await rm(file, { force: true }).catch(() => undefined);
    // A swarm that never wrote anything leaves no directory behind.
    await rmdir(swarmDir).catch(() => undefined);
    held.delete(file);
  };
}

const taskBrief = (brief: string, task: string): string =>
  brief.trim() === "" ? task : `${brief}\n\nTarget: ${task}`;

async function openRoster(
  options: SwarmSessionOptions,
  swarmDir: string,
  onChange: () => void,
): Promise<RosterStore> {
  try {
    return await RosterStore.open({
      swarmDir,
      coordinatorModel: options.coordinatorModel,
      onChange,
    });
  } catch (error) {
    const file = path.join(swarmDir, "roster.json");
    try {
      await rename(file, `${file}.bak`);
    } catch {
      throw error;
    }
    options.notify(
      `pi-swarm: moved the unreadable ${path.basename(file)} to ${path.basename(file)}.bak; starting with an empty roster (${detail(error)})`,
      "warning",
    );
    return RosterStore.open({ swarmDir, coordinatorModel: options.coordinatorModel, onChange });
  }
}

async function openBoard(
  options: SwarmSessionOptions,
  swarmDir: string,
  members: () => readonly ReturnType<typeof boardMember>[],
  onWake: NonNullable<Parameters<typeof BoardStore.open>[0]["onWake"]>,
  onCommit: (post: BoardPost) => void,
): Promise<BoardStore> {
  const open = () =>
    BoardStore.open({
      swarmDir,
      members,
      onWake,
      onCommit,
      onWarn: (warning) => options.notify(`pi-swarm: ${warning}`, "warning"),
    });
  try {
    return await open();
  } catch (error) {
    const file = path.join(swarmDir, "board.jsonl");
    try {
      await rename(file, `${file}.bak`);
    } catch {
      throw error;
    }
    options.notify(
      `pi-swarm: moved the unreadable ${path.basename(file)} to ${path.basename(file)}.bak; starting with an empty board (${detail(error)})`,
      "warning",
    );
    return open();
  }
}

export interface SwarmActionsDeps {
  roster: RosterStore;
  board: BoardStore;
  runtime: WorkerRuntime;
  availableModels: () => readonly ModelRef[];
  allModels: () => readonly ModelRef[];
  scopedModels: () => readonly ModelRef[];
  coordinatorSessionFile?: () => string | undefined;
  setCoordinatorModel: (ref: string) => Promise<boolean>;
  maxLiveWorkers?: number;
  acpAgents?: AcpAgentRegistry;
  endCoordinatorCatchUp?: () => void;
}

/**
 * Shared swarm action handler (used by both `SwarmSession` and runtime tests), enforcing
 * authorization, group addressing/kill, capacity, model validation, and clean-leaf forking.
 */
export function createSwarmActions(deps: SwarmActionsDeps): SwarmActionHandler {
  const acpAgents = mergeAcpAgents(deps.acpAgents);
  const requestedAcpAgent = (ref: string): string | undefined => {
    const parsed = parseAcpModelRef(ref, acpAgents);
    return parsed.kind === "ok" ? parsed.ref.agent : undefined;
  };
  const actor = (name: string): RosterMember => {
    const member = deps.roster.get(name);
    if (member === undefined) throw new Error(`unknown member "${clipText(name)}"`);
    return member;
  };

  const activeActor = (name: string): RosterMember => {
    const member = actor(name);
    if (member.status !== "active") {
      throw new Error(`member "${clipText(name)}" is ${member.status} and cannot act`);
    }
    return member;
  };

  const decide = (request: {
    action: SwarmAction;
    caller: RosterMember;
    spawnName?: string;
    target?: RosterMember;
  }): void => {
    const decision = authorize({
      ...request,
      maxDepth: DEFAULT_MAX_DEPTH,
    });
    if (!decision.allowed) throw new Error(decision.reason);
  };

  /**
   * Resolves a reference the caller typed, which may be a bare model id and/or carry Pi's
   * `:<thinking>`, into the canonical `provider/id[:<thinking>]` every later step stores and looks up
   * exactly, so the runtime, `roster.json`, revival, and inheriting helpers never re-resolve an id.
   */
  const knownModel = (ref: string): { canonical: string; bare: string } => {
    const parsedAcp = parseAcpModelRef(ref, acpAgents);
    if (parsedAcp.kind === "unknown_agent") {
      throw new Error(
        `model "${clipText(ref)}" names unknown ACP agent "${clipText(parsedAcp.agent)}"; configured ACP agents: ${parsedAcp.configured.join(", ")}`,
      );
    }
    if (parsedAcp.kind === "empty_model") {
      throw new Error(`model "${clipText(ref)}" needs a model name after "${parsedAcp.agent}#"`);
    }
    if (parsedAcp.kind === "ok") {
      const profile = acpAgents[parsedAcp.ref.agent];
      // Reject an unsupported explicit level before any mutation so the request is never silently
      // ignored and no unrevivable reference is written to roster.json.
      if (parsedAcp.ref.thinkingLevel !== undefined && profile?.thinkingConfigId === undefined) {
        throw new Error(
          `model "${clipText(ref)}" asks for thinking level "${parsedAcp.ref.thinkingLevel}", but ACP agent "${clipText(parsedAcp.ref.agent)}" has no thinkingConfigId`,
        );
      }
      // An external-runtime reference keeps its prefix in the canonical form so revival and every
      // later lookup route the same way; the ACP server validates the model ID and level when it
      // opens.
      return { canonical: ref, bare: ref };
    }
    const models = deps.availableModels();
    const resolution = resolveModelRef(ref, models);
    if (resolution.status === "resolved") {
      const bare = `${resolution.model.provider}/${resolution.model.id}`;
      const suffix = resolution.thinkingLevel === undefined ? "" : `:${resolution.thinkingLevel}`;
      return { canonical: `${bare}${suffix}`, bare };
    }
    if (resolution.status === "ambiguous") {
      const refs = resolution.candidates.map((model) => `${model.provider}/${model.id}`).sort();
      const matches = listModels(refs, MAX_MODELS_SUGGESTED, ", ");
      throw new Error(`ambiguous model "${clipText(ref)}": matches ${matches}; pass a provider/id`);
    }
    const known = models.map((model) => `${model.provider}/${model.id}`);
    throw new Error(
      `unknown model "${clipText(ref)}": choose one of ${listModels(known, MAX_MODELS_SUGGESTED, ", ")}; swarm({ action: "models" }) lists them`,
    );
  };

  const resolveModel = (ref: string | null, caller: string): string => {
    if (ref === null) {
      throw new Error(`"${clipText(caller)}" has no model to spawn with: pass model`);
    }
    return knownModel(ref).canonical;
  };

  const forkSource = async (source: string): Promise<string> => {
    actor(source);
    const file =
      source === COORDINATOR ? deps.coordinatorSessionFile?.() : deps.runtime.sessionFile(source);
    if (file === undefined || !(await exists(file))) {
      throw new Error(
        `cannot fork from "${clipText(source)}": it has no persisted session file, so there is no history to fork`,
      );
    }
    return file;
  };

  return {
    async add(caller: string, input: SwarmAddInput): Promise<SwarmAddResult> {
      const callerMember = actor(caller);
      if (input.brief.trim() === "") {
        throw new Error(`swarm(add) for "${clipText(input.name)}" needs a non-empty brief`);
      }
      if (input.n !== undefined && input.tasks !== undefined) {
        throw new Error(`give either n or tasks for "${clipText(input.name)}", not both`);
      }
      const count = input.tasks === undefined ? (input.n ?? 1) : input.tasks.length;
      if (!Number.isInteger(count) || count < 1) {
        throw new Error(
          `worker count for "${clipText(input.name)}" must be a positive integer, got ${clipText(String(count))}`,
        );
      }
      if (count > MAX_BATCH_WORKERS) {
        throw new Error(
          `worker count for "${clipText(input.name)}" is limited to ${MAX_BATCH_WORKERS}, got ${count}`,
        );
      }
      const limit = deps.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
      const exclude = new Set<string>([caller, ...(input.fork === undefined ? [] : [input.fork])]);
      const live = liveWorkerCount(deps.roster.members()) + (deps.runtime.reservedCount?.() ?? 0);
      const reclaimable = deps.runtime.reclaimableCount?.(exclude) ?? 0;
      if (live + count - reclaimable > limit) {
        throw new Error(
          `cannot add ${count} worker${count === 1 ? "" : "s"}: ${live} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`,
        );
      }
      const names =
        input.tasks === undefined
          ? expandNames(input.name, input.n ?? 1)
          : taskNames(input.name, input.tasks);
      for (const name of names) {
        decide({ action: "add", caller: callerMember, spawnName: name });
      }
      const model = resolveModel(input.model ?? callerMember.model, caller);
      const modelAgent = requestedAcpAgent(model);
      if (modelAgent !== undefined) {
        if (input.fork !== undefined) {
          throw new Error(
            `cannot fork into the ACP model "${clipText(model)}": ACP workers start a fresh session`,
          );
        }
        const monitorName = names.find((name) => isMonitorName(name));
        if (monitorName !== undefined) {
          throw new Error(
            `cannot add monitor "${clipText(monitorName)}" on the ACP model "${clipText(model)}": an ACP worker posts its reply every turn and would wake its spawner`,
          );
        }
      }
      if (input.fork !== undefined) {
        const sourceMember = deps.roster.get(input.fork);
        const sourceAgent = acpAgentOfModelRef(sourceMember?.model, acpAgents);
        if (sourceAgent !== undefined) {
          throw new Error(
            `cannot fork from ${sourceAgent} worker "${clipText(input.fork)}": its ${sourceAgent} history is not interchangeable with a Pi worker's`,
          );
        }
      }
      const forkFrom = input.fork === undefined ? undefined : await forkSource(input.fork);
      const callerNow = deps.roster.get(callerMember.name);
      if (
        callerMember.name !== COORDINATOR &&
        (callerNow === undefined ||
          callerNow.status !== "active" ||
          callerNow.sessionFile !== callerMember.sessionFile ||
          callerNow.workspaceRecord?.path !== callerMember.workspaceRecord?.path ||
          callerNow.spawnSeq !== callerMember.spawnSeq)
      ) {
        throw new Error(`spawner "${clipText(caller)}" changed while adding`);
      }
      const briefs =
        input.tasks === undefined
          ? names.map(() => input.brief)
          : input.tasks.map((task) => taskBrief(input.brief, task));
      const workspace = input.workspace ?? "inherit";
      let liveAfterFork =
        liveWorkerCount(deps.roster.members()) + (deps.runtime.reservedCount?.() ?? 0);
      if (liveAfterFork + names.length > limit) {
        await deps.runtime.reclaimSlots?.(liveAfterFork + names.length - limit, exclude);
        liveAfterFork =
          liveWorkerCount(deps.roster.members()) + (deps.runtime.reservedCount?.() ?? 0);
      }
      if (liveAfterFork + names.length > limit) {
        throw new Error(
          `cannot add ${names.length} worker${names.length === 1 ? "" : "s"}: ${liveAfterFork} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`,
        );
      }

      const slots: (SpawnedWorker | undefined)[] = new Array(names.length);
      const failures: (AddFailedWorker | undefined)[] = new Array(names.length);
      let failedIndex = -1;
      let failedError: unknown;
      let next = 0;
      let turn: Promise<void> = Promise.resolve();
      const nextBriefTurn = (): SpawnBriefOrder => {
        const current = turn;
        let release: () => void = () => undefined;
        turn = new Promise<void>((done) => {
          release = done;
        });
        return { turn: current, release };
      };
      const spawnNext = async (): Promise<void> => {
        for (;;) {
          const index = next;
          if (index >= names.length || failedIndex >= 0) return;
          // A caller killed or replaced mid-batch stops spawning; the rest is reported as skipped.
          const current = deps.roster.get(callerMember.name);
          if (
            current === undefined ||
            current.status !== "active" ||
            current.sessionFile !== callerMember.sessionFile ||
            current.workspaceRecord?.path !== callerMember.workspaceRecord?.path ||
            current.spawnSeq !== callerMember.spawnSeq
          ) {
            return;
          }
          next += 1;
          try {
            slots[index] = await deps.runtime.spawn({
              caller: callerMember.name,
              name: names[index],
              brief: briefs[index],
              model,
              workspace,
              briefOrder: nextBriefTurn(),
              ...(forkFrom === undefined ? {} : { forkFrom }),
            });
          } catch (error) {
            failures[index] = { name: names[index], error: detail(error) };
            if (failedIndex < 0 || index < failedIndex) {
              failedIndex = index;
              failedError = error;
            }
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(SPAWN_CONCURRENCY, names.length) }, spawnNext),
      );
      const members = slots.filter((entry): entry is SpawnedWorker => entry !== undefined);
      const failed = failures.filter((entry): entry is AddFailedWorker => entry !== undefined);
      const skipped = names.slice(next);
      if (failed.length > 0 && members.length === 0) throw failedError;
      return {
        members,
        ...(failed.length > 0 ? { failed } : {}),
        ...(skipped.length > 0 ? { skipped } : {}),
      };
    },

    async kill(caller: string, name: string): Promise<{ killed: KilledWorker[] }> {
      const callerMember = actor(caller);
      const exact = deps.roster.get(name);
      if (exact !== undefined && exact.status !== "killed") {
        decide({ action: "kill", caller: callerMember, target: exact });
        return { killed: [await deps.runtime.kill(name)] };
      }

      const liveGroup = groupMembers(deps.roster.members(), name).filter(
        (member) => member.status !== "killed",
      );
      if (liveGroup.length === 0) {
        if (exact === undefined) throw new Error(`unknown member "${clipText(name)}"`);
        decide({ action: "kill", caller: callerMember, target: exact });
        throw new Error(`member "${clipText(name)}" is already killed`);
      }
      const authorized = liveGroup.filter(
        (target) =>
          authorize({
            action: "kill",
            caller: callerMember,
            target,
            maxDepth: DEFAULT_MAX_DEPTH,
          }).allowed,
      );
      if (authorized.length === 0) {
        decide({ action: "kill", caller: callerMember, target: liveGroup[0] });
      }
      const killed: KilledWorker[] = [];
      for (const target of authorized) {
        // A caller killed partway through a group kill has no authority over the rest.
        if (deps.roster.get(callerMember.name)?.status !== "active") break;
        killed.push(await deps.runtime.kill(target.name));
      }
      return { killed };
    },

    async model(caller: string, input: SwarmModelInput): Promise<SwarmModelResult> {
      const callerMember = actor(caller);
      const targetName = input.name ?? callerMember.name;
      const target = actor(targetName);
      decide({ action: "model", caller: callerMember, target });
      const rawRef = input.model ?? callerMember.model;
      if (rawRef === null) {
        throw new Error(`"${clipText(caller)}" has no model to switch to: pass model`);
      }
      const { canonical: ref, bare } = knownModel(rawRef);
      const requestedAgent = requestedAcpAgent(ref);
      if (target.name === COORDINATOR && requestedAgent !== undefined) {
        throw new Error(
          `the coordinator cannot run on the ACP model "${clipText(ref)}": the coordinator is Pi's own session`,
        );
      }
      const currentAgent = acpAgentOfModelRef(target.model, acpAgents);
      // Persisted session ids belong to the originating ACP server and cannot be resumed by a
      // different CLI process, so switching is allowed only between Pi models or within one ACP agent.
      if (target.name !== COORDINATOR && requestedAgent !== currentAgent) {
        throw new Error(
          `cannot switch "${clipText(target.name)}" between ${currentAgent ?? "Pi"} and ${requestedAgent ?? "Pi"} models: their session histories are not interchangeable; add a new worker instead`,
        );
      }

      if (target.name === COORDINATOR) {
        if (!(await deps.setCoordinatorModel(ref))) {
          throw new Error(`"${clipText(ref)}" has no configured credentials`);
        }
        // Pi owns the coordinator's thinking level and `model_select` records the bare model.
        const current = deps.roster.get(COORDINATOR);
        const updated =
          current?.model === bare
            ? current
            : await deps.roster.update(COORDINATOR, { model: bare });
        return {
          name: COORDINATOR,
          model: ref,
          state: updated.state,
          switched: "coordinator",
        };
      }

      const switched = await deps.runtime.switchModel(callerMember.name, target.name, ref);
      return { name: target.name, ...switched };
    },

    async status(caller: string): Promise<SwarmStatus> {
      decide({ action: "status", caller: actor(caller) });
      const table = deps.board.memberTable();
      const members = table.members.map((row) => {
        const lastActivityAt = deps.runtime.lastActivityAt?.(row.name);
        return lastActivityAt === undefined ? row : { ...row, lastActivityAt };
      });
      return { title: deps.roster.title, ...table, members };
    },

    async models(caller: string, options?: { all?: boolean }): Promise<SwarmModels> {
      const callerMember = actor(caller);
      decide({ action: "models", caller: callerMember });
      const all = options?.all === true;
      const scoped = deps.scopedModels();
      const refs = all ? deps.allModels() : scoped.length > 0 ? scoped : deps.availableModels();
      const models = [...new Set(refs.map((ref) => `${ref.provider}/${ref.id}`))].sort();
      return { all, current: callerMember.model, models };
    },

    async title(caller: string, title: string): Promise<{ title: string }> {
      decide({ action: "title", caller: actor(caller) });
      return { title: await deps.roster.setTitle(title) };
    },

    post(caller: string, text: string) {
      activeActor(caller);
      return deps.runtime.post(caller, text);
    },

    read(caller: string, input) {
      activeActor(caller);
      const { readSeq } = deps.board.counters(caller);
      const result = deps.board.readPosts({ ...input, member: caller }, false);
      if (result.kind !== "posts") return result;
      // Only posts the caller has not read yet: a re-read must not deliver a note's text again.
      const unread = result.posts.filter(
        (post) => post.seq > readSeq && !deps.board.isDelivered(caller, post.seq),
      );
      const expanded = new Map(
        deps.board.expandForDelivery(caller, unread).map((post) => [post.seq, post]),
      );
      deps.board.markDelivered(
        caller,
        result.posts.map((post) => post.seq),
      );
      return { ...result, posts: result.posts.map((post) => expanded.get(post.seq) ?? post) };
    },

    wait(
      caller: string,
      since: number | undefined,
      mentionsOnly?: boolean,
      from?: readonly string[],
    ) {
      activeActor(caller);
      const result = deps.board.wait({
        member: caller,
        ...(since === undefined ? {} : { since }),
        ...(mentionsOnly === undefined ? {} : { mentionsOnly }),
        ...(from === undefined ? {} : { from }),
        scanFromCursor: true,
      });
      const hasFrom = from?.some((name) => name.length > 0) === true;
      if (result.status === "unread") {
        const lastSeq = result.posts.at(-1)?.seq ?? 0;
        const seen = new Set(result.posts.map((post) => post.seq));
        deps.board.markDelivered(caller, seen);
        if (result.omitted !== undefined && result.omitted > 0) {
          // The cap's omission hint documents the older skipped posts: read_board can page them.
          // With `from`, keep unread mentions from other members deliverable.
          if (hasFrom) deps.board.advanceReadUntilMention(caller, result.head, seen);
          else deps.board.advanceReadSeq(caller, result.head);
        } else if (lastSeq > 0) {
          // Every waking post at or before lastSeq is in this delivery (or was already read);
          // posts that do not wake this member may be crossed without losing a mention.
          deps.board.advanceReadUntilMention(caller, lastSeq, seen);
        }
      } else if (result.since > 0) {
        // A `since` past the cursor skips posts unread; a skipped mention must stay deliverable.
        deps.board.advanceReadUntilMention(caller, result.since);
      }
      // Parking, asking for mentions only, or scoping with `from` ends global catch-up.
      if (mentionsOnly !== false || hasFrom || result.status === "parked") {
        if (caller === COORDINATOR) deps.endCoordinatorCatchUp?.();
        else deps.runtime.endCatchUp(caller);
      }
      return result.status === "unread"
        ? { ...result, posts: deps.board.expandForDelivery(caller, result.posts) }
        : result;
    },
  };
}

/**
 * One Pi session's swarm: owns roster, flat board, workspace manager, worker runtime, watchdog,
 * and swarm actions without circular late-binding.
 */
export class SwarmSession {
  readonly swarmDir: string;
  readonly roster: RosterStore;
  readonly board: BoardStore;
  readonly workspace: WorkspaceManager;
  readonly runtime: WorkerRuntime;
  readonly watchdog: StallWatchdog;
  readonly actions: SwarmActionHandler;
  readonly active: boolean;
  readonly #shutdownTimeoutMs: number;
  readonly #listeners: Set<() => void>;
  readonly #release: () => Promise<void>;
  #closed = false;

  private constructor(input: {
    swarmDir: string;
    roster: RosterStore;
    board: BoardStore;
    workspace: WorkspaceManager;
    runtime: WorkerRuntime;
    watchdog: StallWatchdog;
    actions: SwarmActionHandler;
    active: boolean;
    shutdownTimeoutMs: number;
    listeners: Set<() => void>;
    release: () => Promise<void>;
  }) {
    this.swarmDir = input.swarmDir;
    this.roster = input.roster;
    this.board = input.board;
    this.workspace = input.workspace;
    this.runtime = input.runtime;
    this.watchdog = input.watchdog;
    this.actions = input.actions;
    this.active = input.active;
    this.#shutdownTimeoutMs = input.shutdownTimeoutMs;
    this.#listeners = input.listeners;
    this.#release = input.release;
  }

  watch(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  static async open(options: SwarmSessionOptions): Promise<SwarmSession> {
    const swarmDir = swarmDirFor(options.agentDir, options.sessionId);
    const release = await claimSwarmDir(swarmDir);
    try {
      return await SwarmSession.#restore(options, swarmDir, release);
    } catch (error) {
      await release();
      throw error;
    }
  }

  static async #restore(
    options: SwarmSessionOptions,
    swarmDir: string,
    release: () => Promise<void>,
  ): Promise<SwarmSession> {
    const listeners = new Set<() => void>();
    const changed = (): void => {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // Display listeners must never break mutations.
        }
      }
    };

    const roster = await openRoster(options, swarmDir, changed);
    await roster.healCrashedWorkers();

    let runtime: WorkerRuntime | undefined;
    let watchdog: StallWatchdog | undefined;
    let actions: SwarmActionHandler | undefined;

    const board = await openBoard(
      options,
      swarmDir,
      () => roster.members().map((member) => boardMember(member, options.cwd)),
      (member, posts, mentionsOnly, omitted) => {
        if (member === COORDINATOR) {
          options.wakeCoordinator(posts, omitted, mentionsOnly);
          return;
        }
        void runtime?.wake(member, posts, omitted, mentionsOnly);
      },
      (post) => {
        changed();
        watchdog?.observe(post);
      },
    );

    const workspace = new WorkspaceManager({ swarmDir });
    runtime = await WorkerRuntime.open({
      swarmDir,
      coordinatorCwd: options.cwd,
      roster,
      board,
      workspace,
      ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
      agentDir: options.agentDir,
      ...(options.createSession === undefined ? {} : { createSession: options.createSession }),
      ...(options.workerExtensions === undefined
        ? {}
        : { workerExtensions: options.workerExtensions }),
      ...(options.workerSkills === undefined ? {} : { workerSkills: options.workerSkills }),
      ...(options.workerContextFiles === undefined
        ? {}
        : { workerContextFiles: options.workerContextFiles }),
      ...(options.workerThinkingLevel === undefined
        ? {}
        : { workerThinkingLevel: options.workerThinkingLevel }),
      ...(options.acpAgents === undefined ? {} : { acpAgents: options.acpAgents }),
      ...(options.maxLiveWorkers === undefined ? {} : { maxLiveWorkers: options.maxLiveWorkers }),
      ...(options.recordUsage === undefined ? {} : { recordUsage: options.recordUsage }),
      customTools: (name) => {
        if (actions === undefined) {
          throw new Error("the worker tools were built before swarm actions existed");
        }
        return createWorkerTools({ caller: name, actions });
      },
    });

    await runtime.retryPendingCleanup();

    const restored = board.recentPosts(1).at(-1);
    const stall = new StallWatchdog({
      members: () => roster.members(),
      wake: (name, text) => runtime.tickMonitor(name, text),
      ...(restored === undefined ? {} : { restored }),
      ...(options.watchdogIntervalMs === undefined
        ? {}
        : { intervalMs: options.watchdogIntervalMs }),
      ...(options.watchdogScheduler === undefined ? {} : { scheduler: options.watchdogScheduler }),
    });
    watchdog = stall;

    actions = createSwarmActions({
      roster,
      board,
      runtime,
      availableModels: options.availableModels,
      allModels: options.allModels,
      scopedModels: options.scopedModels,
      coordinatorSessionFile: options.coordinatorSessionFile,
      setCoordinatorModel: options.setCoordinatorModel,
      maxLiveWorkers: options.maxLiveWorkers,
      ...(options.acpAgents === undefined ? {} : { acpAgents: options.acpAgents }),
      endCoordinatorCatchUp: options.endCoordinatorCatchUp,
    });

    // A cursor above head (a board reset after corruption) would drop every new post as read.
    const head = board.head();
    for (const member of roster.members()) {
      const readSeq = Math.min(member.readSeq ?? 0, head);
      if (readSeq > 0) board.advanceReadSeq(member.name, readSeq);
    }

    for (const member of roster.members()) {
      if (member.status === "killed" || member.state === "spawning") continue;
      const hasReadSeq = member.readSeq !== undefined;
      const readSeq = Math.min(member.readSeq ?? 0, head);
      const since =
        member.parkedOn !== null
          ? Math.max(member.parkedOn, readSeq)
          : hasReadSeq
            ? readSeq
            : board.head();
      const mentionsOnly = member.parkedMode !== "anything";
      const parked = board.wait({ member: member.name, since, mentionsOnly });
      if (parked.status === "unread") {
        if (member.name === COORDINATOR) {
          options.wakeCoordinator(parked.posts, parked.omitted, mentionsOnly);
        } else void runtime.wake(member.name, parked.posts, parked.omitted, mentionsOnly);
      }
    }

    const active = roster
      .members()
      .some((member) => member.name !== COORDINATOR && member.status !== "killed");
    return new SwarmSession({
      swarmDir,
      roster,
      board,
      workspace,
      runtime,
      watchdog: stall,
      actions,
      active,
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      listeners,
      release,
    });
  }

  setCoordinatorState(state: "working" | "waiting"): void {
    this.roster.setLiveState(COORDINATOR, state);
  }

  parkCoordinator(): void {
    if (this.board.isParked(COORDINATOR)) return;
    const since = Math.max(this.board.counters(COORDINATOR).readSeq, this.board.head());
    this.board.park(COORDINATOR, since, true);
  }

  /** Shuts the swarm down, removing its directory when `discard` (a `quit`) is set. */
  async close(options: { discard?: boolean } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.watchdog.dispose();
      await this.runtime.shutdown(this.#shutdownTimeoutMs);
      await this.board.close();
      if (options.discard) await this.#discard();
    } finally {
      this.roster.close();
      await this.#release();
    }
  }

  async #discard(): Promise<void> {
    const key = path.basename(this.swarmDir);
    if (path.basename(path.dirname(this.swarmDir)) !== SWARM_DIR) return;
    if (key === "" || key === "." || key === "..") return;
    try {
      let pending = false;
      // Managed workspaces this quit leaves gone: if the directory must stay, their rows say so.
      const removedPaths: string[] = [];
      for (const member of this.roster.members()) {
        const record = member.workspaceRecord;
        if (record === null) continue;
        if (!(record.managed && record.mode === "share")) {
          try {
            await stat(record.path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              if (record.managed) removedPaths.push(path.resolve(record.path));
              continue;
            }
          }
        }
        const cleaned = await this.workspace.cleanup(member.name, record);
        if (cleaned.status !== "cleanup_pending") {
          if (record.managed && cleaned.status === "cleaned") {
            removedPaths.push(path.resolve(record.path));
          }
          continue;
        }
        pending = true;
        // Persisted so the next open retries the removal.
        await this.roster.update(member.name, {
          status: "killed",
          workspaceRecord: { ...record, cleanupPending: true },
        });
      }
      if (!pending) {
        await rm(this.swarmDir, { recursive: true, force: true });
        return;
      }
      const insideRemoved = (candidate: string): boolean => {
        const resolved = path.resolve(candidate);
        return removedPaths.some((parent) => {
          const relative = path.relative(parent, resolved);
          return (
            relative === "" || (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
          );
        });
      };
      // The kept directory reopens later: a member whose workspace (or inherited parent path) is
      // gone cannot be revived, so mark it killed rather than leaving it stopped on a dead cwd.
      for (const member of this.roster.members()) {
        if (member.status === "killed" || member.workspaceRecord === null) continue;
        if (!insideRemoved(member.workspaceRecord.path)) continue;
        await this.roster.update(member.name, {
          status: "killed",
          workspaceRecord: { ...member.workspaceRecord, cleanupPending: false },
        });
      }
    } catch {
      // Teardown is best effort.
    }
  }
}
