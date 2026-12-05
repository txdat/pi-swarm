import { stat } from "node:fs/promises";
import type { MemberCounters, MemberRole } from "../board/board-store.ts";
import type { WorkspaceMode } from "../workspace/workspace-manager.ts";
import { authorize, DEFAULT_MAX_DEPTH } from "./authorization.ts";
import { SwarmError } from "./errors.ts";
import { DEFAULT_MAX_LIVE_WORKERS, liveWorkerCount } from "./live-workers.ts";
import { expandNames, taskNames } from "./names.ts";
import type { RosterMember, RosterState } from "./roster.ts";
import { RosterStore } from "./roster.ts";
import type {
  KilledWorker,
  SpawnBriefOrder,
  SpawnedWorker,
  WorkerRuntime,
} from "./worker-runtime.ts";

/**
 * How many workers of one `add` may be spawning at once. A spawn's cost is dominated by Git workspace
 * creation and `DefaultResourceLoader.reload()` — a child process, disk reads, module work — so a few
 * at a time remove most of a batch's latency: at 4 a batch of 8 takes two rounds instead of eight.
 * It is at most half the default live-worker cap, so a batch the cap admits is never mostly
 * mid-spawn, and it bounds the concurrent Git processes and reloads a 20-name batch would otherwise
 * fork at once. Rejected: 2, which still needs four rounds for that batch, and an unbounded
 * `Promise.all`, which gives a large batch 20 simultaneous Git processes and session builds, and
 * lets every name of a batch start before the first one's outcome is known.
 */
export const SPAWN_CONCURRENCY = 4;

export interface ModelRef {
  provider: string;
  id: string;
}

const exists = async (file: string): Promise<boolean> => {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
};

/**
 * One `tasks` worker's brief: the coordinator's shared brief, then the slice it targets. A blank
 * shared brief leaves the task text as it is, so a plain `tasks` batch dispatches what it always did.
 */
const taskBrief = (brief: string | undefined, task: string): string =>
  brief === undefined || brief.trim() === "" ? task : `${brief}\n\nTarget: ${task}`;

export interface SwarmOrchestratorOptions {
  swarmDir: string;
  /** The one roster store the board and the worker runtime read and write; opened here when absent. */
  roster?: RosterStore;
  /** Executes `add`, `kill`, and a worker's `model`; actions that reach a session need it. */
  workerRuntime?: WorkerRuntime;
  /** The models `model` validates against, from `ctx.modelRegistry.getAvailable()`. */
  availableModels(): readonly ModelRef[];
  /** Every model known to the registry, listed by the `all` variant of `models`. */
  allModels?(): readonly ModelRef[];
  /**
   * The models the host scoped this session to (`--models` / `enabledModels`). `models` lists them
   * when there are any; an empty or absent scope means every available model is offered, which is
   * Pi's own reading of an unscoped session.
   */
  scopedModels?(): readonly ModelRef[];
  maxDepth?: number;
  /** The live workers one swarm may hold at once; defaults to `DEFAULT_MAX_LIVE_WORKERS`. */
  maxLiveWorkers?: number;
  coordinatorModel?: string | null;
  /**
   * Each member's two board counters, read from the store that owns them. A status row reports them
   * from here instead of the roster, so the two tables a coordinator reads cannot disagree; an
   * orchestrator built without a board omits it and both counters report 0.
   */
  counters?(name: string): MemberCounters;
  /**
   * The host session's own file, which `add` forks from when the source is the coordinator. The
   * roster never holds it, so a host that does not attach its session cannot fork it.
   */
  coordinatorSessionFile?(): string | undefined;
  /**
   * Switch the coordinator's own model through the host ExtensionAPI (`pi.setModel`); `false` when
   * the model has no configured credentials. Absent when no host session is attached.
   */
  setCoordinatorModel?(ref: string): Promise<boolean>;
}

export interface SwarmStatusRow {
  name: string;
  role: MemberRole;
  state: RosterState;
  model: string | null;
  channels: string[];
  spawner: string | null;
  depth: number;
  parkedOn: number | null;
  readSeq: number;
  lastPostSeq: number;
}

export interface SwarmStatus {
  title: string | null;
  members: SwarmStatusRow[];
  killedCount: number;
}

export interface SwarmModels {
  all: boolean;
  current: string | null;
  models: string[];
}

export interface SwarmTitle {
  title: string;
}

export interface SwarmAddInput {
  name: string;
  brief?: string;
  model?: string;
  workspace?: WorkspaceMode;
  channels?: readonly string[];
  role?: MemberRole;
  n?: number;
  tasks?: readonly string[];
  /** The member whose conversation the new worker continues. */
  fork?: string;
}

export interface SwarmAddResult {
  members: SpawnedWorker[];
}

/** The `model` action's request: omitted `name` always resolves to the caller. */
export interface SwarmModelInput {
  name?: string;
  model?: string;
}

export interface SwarmModelResult {
  name: string;
  model: string;
  state: RosterState;
  /** Which of the three switch paths ran; the caller reads it back in the tool result. */
  switched: "coordinator" | "self" | "waiting";
}

/**
 * The `swarm` actions that do not spawn or kill: `status`, `models`, `model`, and `title`. The
 * roster is the only authority on a caller's role, depth, and spawner, so each action resolves the
 * caller's name before it decides anything.
 */
export class SwarmOrchestrator {
  private readonly roster: RosterStore;
  private readonly options: SwarmOrchestratorOptions;

  private constructor(roster: RosterStore, options: SwarmOrchestratorOptions) {
    this.roster = roster;
    this.options = options;
  }

  static async open(options: SwarmOrchestratorOptions): Promise<SwarmOrchestrator> {
    const roster =
      options.roster ??
      (await RosterStore.open({
        swarmDir: options.swarmDir,
        coordinatorModel: options.coordinatorModel,
      }));
    return new SwarmOrchestrator(roster, options);
  }

  /**
   * Spawn one or more workers. Validation, authorization, name expansion, and the whole-batch live
   * cap all happen before the first workspace or session exists; the names then spawn concurrently
   * under `SPAWN_CONCURRENCY`, so a name that fails rolls back only itself and leaves the names
   * already spawning to finish as they would have.
   */
  async add(caller: string, input: SwarmAddInput): Promise<SwarmAddResult> {
    const actor = this.#actor(caller);
    const role = input.role ?? "worker";
    this.#decide({ action: "add", caller: actor, spawnRole: role });
    const runtime = this.#runtime();
    if (input.n !== undefined && input.tasks !== undefined) {
      throw new SwarmError(`give either n or tasks for "${input.name}", not both`);
    }
    const model = this.#model(input.model ?? actor.model, caller);
    // Resolving the fork source here, not inside the spawn, keeps every name of the batch behind
    // one check and rejects an unforkable source before any workspace or roster row exists.
    const forkFrom = input.fork === undefined ? undefined : await this.#forkSource(input.fork);
    const names =
      input.tasks === undefined
        ? expandNames(input.name, input.n ?? 1)
        : taskNames(input.name, input.tasks);
    const briefs =
      input.tasks === undefined
        ? names.map(() => input.brief ?? "")
        : input.tasks.map((task) => taskBrief(input.brief, task));
    const channels =
      input.channels === undefined || input.channels.length === 0 ? ["main"] : [...input.channels];
    const workspace = input.workspace ?? "inherit";
    this.#assertLiveCapacity(names.length);

    const members: SpawnedWorker[] = new Array(names.length);
    // The failure `add` reports: the lowest index that failed, so a batch answers with the name the
    // sequential spawn would have reached first, while every other name keeps the outcome it reached.
    let failedIndex = -1;
    let failedError: unknown;
    let next = 0;
    let turn: Promise<void> = Promise.resolve();
    /**
     * The brief turn for the spawn of the next name. Awaiting `turn` holds that spawn's brief until
     * the name before it appended its own, and releasing hands it to the following name, so the
     * batch's briefs keep the input order the sequential spawn produced even though the sessions
     * are created concurrently.
     */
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
        // A name that failed keeps the names after it from starting; the ones already spawning
        // finish, which is what leaves the rest of the batch's outcomes as they are.
        if (index >= names.length || failedIndex >= 0) return;
        next += 1;
        try {
          members[index] = await runtime.spawn({
            caller: actor.name,
            name: names[index],
            brief: briefs[index],
            model,
            workspace,
            channels,
            role,
            briefOrder: nextBriefTurn(),
            ...(forkFrom === undefined ? {} : { forkFrom }),
          });
        } catch (error) {
          if (failedIndex < 0 || index < failedIndex) {
            failedIndex = index;
            failedError = error;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SPAWN_CONCURRENCY, names.length) }, spawnNext));
    if (failedIndex >= 0) throw failedError;
    return { members };
  }

  async kill(caller: string, name: string): Promise<KilledWorker> {
    const actor = this.#actor(caller);
    const target = this.#actor(name);
    this.#decide({ action: "kill", caller: actor, target });
    return this.#runtime().kill(name);
  }

  /**
   * Switch a model at runtime. An omitted `name` is always the caller, which is what makes a
   * worker's own mid-turn switch safe: it can only ever reach itself. A member switching another
   * must target a `waiting` worker, whose session the switch resumes.
   */
  async model(caller: string, input: SwarmModelInput): Promise<SwarmModelResult> {
    const actor = this.#actor(caller);
    const target = input.name === undefined ? actor : this.#actor(input.name);
    this.#decide({ action: "model", caller: actor, target });
    if (input.model === undefined) {
      throw new SwarmError('swarm(model) needs a model: pass "provider/id"');
    }
    const model = this.#knownModel(input.model);
    if (target.role === "coordinator") {
      const switched = await this.#coordinatorModel(model);
      return {
        name: target.name,
        model,
        state: switched.state,
        switched: "coordinator",
      };
    }
    const self = target.name === actor.name;
    if (!self && target.state !== "waiting") {
      throw new SwarmError(
        `"${target.name}" is ${target.state}: only a waiting member's model can be switched by another member`,
      );
    }
    const switched = await this.#runtime().switchModel(actor.name, target.name, model);
    return {
      name: target.name,
      model: switched.model,
      state: switched.state,
      switched: self ? "self" : "waiting",
    };
  }

  /** The host session's own model switch: the roster follows the host's answer, never precedes it. */
  async #coordinatorModel(ref: string): Promise<RosterMember> {
    const switchModel = this.options.setCoordinatorModel;
    if (switchModel === undefined) {
      throw new SwarmError(
        "the coordinator's model cannot be switched: no host session is attached to switch it",
      );
    }
    if (!(await switchModel(ref))) {
      throw new SwarmError(`"${ref}" has no configured credentials`);
    }
    // A real host fires `model_select` inside `setModel`, whose handler writes this same row; the
    // row already carrying `ref` is that write, so switching it again would only fsync twice.
    const current = this.roster.get("coordinator");
    return current?.model === ref ? current : this.roster.update("coordinator", { model: ref });
  }

  /** The session file an `add` with `fork` continues, refused before any side effect when absent. */
  async #forkSource(source: string): Promise<string> {
    const member = this.#actor(source);
    const file =
      member.role === "coordinator"
        ? this.options.coordinatorSessionFile?.()
        : this.#runtime().sessionFile(source);
    if (file === undefined || !(await exists(file))) {
      throw new SwarmError(
        `cannot fork from "${source}": it has no persisted session file, so there is no history to fork`,
      );
    }
    return file;
  }

  /**
   * Refuse a batch that would push the swarm past `maxLiveWorkers`. Only a spawn grows the live
   * count through `add`, so this runs once per `add`, before the first workspace or session exists;
   * `WorkerRuntime` applies the same cap to a revival. The roster decides which workers are live:
   * `spawning`, `working`, and `waiting` rows hold or are about to hold a session, while a `stopped`
   * row holds none until a mention revives it and a `killed` row was disposed; the coordinator is
   * the host's own session and never occupies a worker slot. The message names both numbers so a
   * caller can kill a worker or ask for a larger cap.
   */
  #assertLiveCapacity(requested: number): void {
    const limit = this.options.maxLiveWorkers ?? DEFAULT_MAX_LIVE_WORKERS;
    const live = liveWorkerCount(this.roster.members());
    if (live + requested <= limit) return;
    throw new SwarmError(
      `cannot add ${requested} worker${requested === 1 ? "" : "s"}: ${live} live (maxLiveWorkers ${limit}); kill a worker or raise maxLiveWorkers`,
    );
  }

  #runtime(): WorkerRuntime {
    const runtime = this.options.workerRuntime;
    if (runtime === undefined) {
      throw new SwarmError("the worker runtime is not configured: spawning and switching need one");
    }
    return runtime;
  }

  /** The model a spawn uses, refusing a ref the catalogue does not offer before any side effect. */
  #model(ref: string | null, caller: string): string {
    if (ref === null) {
      throw new SwarmError(`"${caller}" has no model to spawn with: pass model`);
    }
    return this.#knownModel(ref);
  }

  #knownModel(ref: string): string {
    const known = this.options.availableModels().map((model) => `${model.provider}/${model.id}`);
    if (!known.includes(ref)) {
      throw new SwarmError(`unknown model "${ref}": choose one of ${known.join(", ")}`);
    }
    return ref;
  }

  async status(caller: string): Promise<SwarmStatus> {
    this.#decide({ action: "status", caller: this.#actor(caller) });
    return {
      title: this.roster.title,
      // The field names mirror the board's roster row so the TUI and the tool handler read one
      // vocabulary; session files and workspace paths stay out of a status result.
      members: this.roster
        .members()
        // A killed member leaves the table and is only counted, the rule `read_board({ status: true })`
        // already applies, so the two tables a coordinator reads cannot disagree. The roster keeps
        // the row itself, which is what a by-name action and a killed mention still resolve.
        .filter((member) => member.state !== "killed")
        .map((member) => {
          // The two counters come from the board, their only owner: the roster no longer holds a
          // copy a restart could make disagree with it, and both fields stay in the result. An
          // orchestrator built without a board reports 0 for both, as the board's own table reports
          // for a member it holds no line for.
          const counters = this.options.counters?.(member.name);
          return {
            name: member.name,
            role: member.role,
            state: member.state,
            model: member.model,
            channels: [...member.channels],
            spawner: member.spawner,
            depth: member.depth,
            parkedOn: member.parkedOn,
            readSeq: counters?.readSeq ?? 0,
            lastPostSeq: counters?.lastPostSeq ?? 0,
          };
        }),
      killedCount: this.roster.killedCount(),
    };
  }

  async models(caller: string, options?: { all?: boolean }): Promise<SwarmModels> {
    const actor = this.#actor(caller);
    this.#decide({ action: "models", caller: actor });
    const all = options?.all === true;
    // The default set is exactly what a `model` request is validated against, so a caller never
    // picks a model the switch would reject. Within that set the session's scope narrows what is
    // offered: a listed model is still one a spawn or switch accepts, while an unscoped session
    // lists every available model, because an empty scope means no scoping is configured.
    const scoped = this.options.scopedModels?.() ?? [];
    const refs = all
      ? (this.options.allModels?.() ?? this.options.availableModels())
      : scoped.length > 0
        ? scoped
        : this.options.availableModels();
    const models = [...new Set(refs.map((ref) => `${ref.provider}/${ref.id}`))].sort();
    return { all, current: actor.model, models };
  }

  async title(caller: string, title: string): Promise<SwarmTitle> {
    this.#decide({ action: "title", caller: this.#actor(caller) });
    return { title: await this.roster.setTitle(title) };
  }

  #actor(name: string): RosterMember {
    const member = this.roster.get(name);
    if (member === undefined) throw new SwarmError(`unknown member "${name}"`);
    return member;
  }

  #decide(request: {
    action: "status" | "models" | "title" | "add" | "kill" | "model";
    caller: RosterMember;
    spawnRole?: MemberRole;
    target?: RosterMember;
  }): void {
    const decision = authorize({
      ...request,
      maxDepth: this.options.maxDepth ?? DEFAULT_MAX_DEPTH,
    });
    if (!decision.allowed) throw new SwarmError(decision.reason);
  }
}
