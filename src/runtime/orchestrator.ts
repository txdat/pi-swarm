import type { MemberRole } from "../board/board-store.ts";
import type { WorkspaceMode } from "../workspace/workspace-manager.ts";
import { authorize, DEFAULT_MAX_DEPTH } from "./authorization.ts";
import { SwarmError } from "./errors.ts";
import { expandNames, taskNames } from "./names.ts";
import type { RosterMember, RosterState } from "./roster.ts";
import { RosterStore } from "./roster.ts";
import type { KilledWorker, SpawnedWorker, WorkerRuntime } from "./worker-runtime.ts";

export interface ModelRef {
  provider: string;
  id: string;
}

export interface SwarmOrchestratorOptions {
  swarmDir: string;
  /** The one roster store the board and the worker runtime read and write; opened here when absent. */
  roster?: RosterStore;
  /** Executes `add` and `kill`; actions that spawn or tear down a session need it. */
  workerRuntime?: WorkerRuntime;
  /** The models `model` validates against, from `ctx.modelRegistry.getAvailable()`. */
  availableModels(): readonly ModelRef[];
  /** Every model known to the registry, listed by the `all` variant of `models`. */
  allModels?(): readonly ModelRef[];
  maxDepth?: number;
  coordinatorModel?: string | null;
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
}

export interface SwarmAddResult {
  members: SpawnedWorker[];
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
}

export interface SwarmAddResult {
  members: SpawnedWorker[];
}

/**
 * The `swarm` actions that do not spawn or kill: `status`, `models`, and `title`. The roster is
 * the only authority on a caller's role, depth, and spawner, so each action resolves the caller's
 * name before it decides anything.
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
   * Spawn one or more workers. Validation, authorization, and name expansion all happen before the
   * first workspace or session exists; each name then spawns independently, so a failure rolls back
   * only the name that failed and leaves the earlier names of the batch live.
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
    const names =
      input.tasks === undefined
        ? expandNames(input.name, input.n ?? 1)
        : taskNames(input.name, input.tasks);
    const briefs =
      input.tasks === undefined ? names.map(() => input.brief ?? "") : [...input.tasks];
    const channels =
      input.channels === undefined || input.channels.length === 0 ? ["main"] : [...input.channels];
    const workspace = input.workspace ?? "inherit";

    const members: SpawnedWorker[] = [];
    for (const [index, name] of names.entries()) {
      members.push(
        await runtime.spawn({
          caller: actor.name,
          name,
          brief: briefs[index],
          model,
          workspace,
          channels,
          role,
        }),
      );
    }
    return { members };
  }

  async kill(caller: string, name: string): Promise<KilledWorker> {
    const actor = this.#actor(caller);
    const target = this.#actor(name);
    this.#decide({ action: "kill", caller: actor, target });
    return this.#runtime().kill(name);
  }

  #runtime(): WorkerRuntime {
    const runtime = this.options.workerRuntime;
    if (runtime === undefined) {
      throw new SwarmError("the worker runtime is not configured: spawning needs one");
    }
    return runtime;
  }

  /** The model a spawn uses, refusing a ref the catalogue does not offer before any side effect. */
  #model(ref: string | null, caller: string): string {
    if (ref === null) {
      throw new SwarmError(`"${caller}" has no model to spawn with: pass model`);
    }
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
      members: this.roster.members().map((member) => ({
        name: member.name,
        role: member.role,
        state: member.state,
        model: member.model,
        channels: [...member.channels],
        spawner: member.spawner,
        depth: member.depth,
        parkedOn: member.parkedOn,
        readSeq: member.readSeq,
        lastPostSeq: member.lastPostSeq,
      })),
      killedCount: this.roster.killedCount(),
    };
  }

  async models(caller: string, options?: { all?: boolean }): Promise<SwarmModels> {
    const actor = this.#actor(caller);
    this.#decide({ action: "models", caller: actor });
    const all = options?.all === true;
    // The default set is exactly what a `model` request is validated against, so a caller never
    // picks a model the switch would reject. Session scoping is not applied here.
    const refs = all
      ? (this.options.allModels?.() ?? this.options.availableModels())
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
    action: "status" | "models" | "title" | "add" | "kill";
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
