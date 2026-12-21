import { mkdir, open as openFile, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { detail } from "../board/board-store.ts";
import type { WorkspaceRecord } from "../workspace/workspace-manager.ts";
import { DEFAULT_MAX_DEPTH } from "./authorization.ts";
import { clipText, validateName } from "./names.ts";

export type DurableStatus = "active" | "stopped" | "killed";
export type LiveState = "spawning" | "working" | "waiting";
export type RosterState = LiveState | "stopped" | "killed";
export type ParkedMode = "mentions" | "anything";

export interface PersistedMember {
  name: string;
  status: DurableStatus;
  model: string | null;
  spawner: string | null;
  depth: number;
  sessionFile: string | null;
  workspaceRecord: WorkspaceRecord | null;
  parkedOn: number | null;
  parkedMode: ParkedMode | null;
  readSeq?: number;
  /** Board seq of a spawn brief the worker never accepted; absent once it accepts any prompt. */
  unbriefedSeq?: number;
  /** On a reused name only: the board head when this member was added. Earlier posts under the
   * name are its predecessor's. */
  spawnSeq?: number;
}

export interface RosterMember extends PersistedMember {
  state: RosterState;
}

export interface RosterPatch {
  status?: DurableStatus;
  liveState?: LiveState;
  model?: string | null;
  sessionFile?: string | null;
  workspaceRecord?: WorkspaceRecord | null;
  parkedOn?: number | null;
  parkedMode?: ParkedMode | null;
  unbriefedSeq?: number | null;
}

export interface AddMemberInput {
  name: string;
  spawner: string;
  model?: string | null;
  /** A workspace known before any session opens (inherit), persisted atomically with the add. */
  workspaceRecord?: WorkspaceRecord;
  /** The board head now; recorded as this member's spawn epoch on every add. */
  spawnSeq?: number;
}

export interface RosterStoreOptions {
  swarmDir: string;
  coordinatorModel?: string | null;
  onChange?: () => void;
}

const COORDINATOR = "coordinator";
export const MAX_TITLE_CHARS = 120;
const MODES = new Set<string>(["inherit", "share", "branch"]);
const isCounter = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;
const normalizeReadSeq = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;

const coordinatorRecord = (model: string | null): PersistedMember => ({
  name: COORDINATOR,
  status: "active",
  model,
  spawner: null,
  depth: 0,
  sessionFile: null,
  workspaceRecord: null,
  parkedOn: null,
  parkedMode: null,
});

const copyPersisted = (member: PersistedMember): PersistedMember => ({
  ...member,
  workspaceRecord: member.workspaceRecord === null ? null : { ...member.workspaceRecord },
});

function parseStatus(raw: Record<string, unknown>, at: string): DurableStatus {
  const v = raw.status ?? raw.state;
  if (v === "active" || v === "spawning" || v === "working" || v === "waiting") return "active";
  if (v === "stopped" || v === "killed") return v;
  throw new Error(`${at} has an unknown status`);
}

function parseWorkspace(value: unknown, where: string): WorkspaceRecord | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") throw new Error(`${where}: workspaceRecord must be an object`);
  const r = value as Record<string, unknown>;
  if (
    typeof r.mode !== "string" ||
    !MODES.has(r.mode) ||
    typeof r.path !== "string" ||
    typeof r.managed !== "boolean" ||
    typeof r.cleanupPending !== "boolean" ||
    (r.repoRoot !== null && typeof r.repoRoot !== "string")
  ) {
    throw new Error(`${where}: invalid workspaceRecord`);
  }
  return {
    mode: r.mode as WorkspaceRecord["mode"],
    path: r.path,
    managed: r.managed,
    cleanupPending: r.cleanupPending,
    repoRoot: r.repoRoot,
  };
}

function parseMember(raw: unknown, index: number, where: string): PersistedMember {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: member ${index + 1} must be an object`);
  }
  const m = raw as Record<string, unknown>;
  if (typeof m.name !== "string") throw new Error(`${where}: member ${index + 1} has no name`);
  if (m.name !== COORDINATOR) validateName(m.name);
  const at = `${where}: member "${m.name}"`;
  const status = parseStatus(m, at);
  if (m.model !== null && m.model !== undefined && typeof m.model !== "string") {
    throw new Error(`${at} has a non-string model`);
  }
  if (m.sessionFile !== null && m.sessionFile !== undefined && typeof m.sessionFile !== "string") {
    throw new Error(`${at} has a non-string sessionFile`);
  }
  if (m.spawner !== null && m.spawner !== undefined && typeof m.spawner !== "string") {
    throw new Error(`${at} has a non-string spawner`);
  }
  if (!isCounter(m.depth)) throw new Error(`${at} has an invalid depth`);
  const parkedOn = m.parkedOn === undefined ? null : m.parkedOn;
  if (parkedOn !== null && !isCounter(parkedOn)) throw new Error(`${at} has an invalid parkedOn`);
  const parkedMode: ParkedMode | null =
    m.parkedMode === "mentions" || m.parkedMode === "anything"
      ? m.parkedMode
      : parkedOn !== null
        ? "mentions"
        : null;
  const hasReadSeq = m.readSeq !== undefined;
  const readSeq = hasReadSeq ? normalizeReadSeq(m.readSeq) : undefined;
  return {
    name: m.name,
    status,
    model: (m.model as string | null) ?? null,
    spawner: (m.spawner as string | null) ?? null,
    depth: m.depth,
    sessionFile: (m.sessionFile as string | null) ?? null,
    workspaceRecord: parseWorkspace(m.workspaceRecord, at),
    parkedOn,
    parkedMode,
    ...(readSeq === undefined ? {} : { readSeq }),
    ...(isCounter(m.unbriefedSeq) ? { unbriefedSeq: m.unbriefedSeq } : {}),
    ...(isCounter(m.spawnSeq) ? { spawnSeq: m.spawnSeq } : {}),
  };
}

interface Draft {
  title: string | null;
  members: PersistedMember[];
}

/**
 * Durable swarm roster (`<swarmDir>/roster.json`). Ephemeral turn/park state (`spawning`, `working`,
 * `waiting`) lives strictly in `#liveStates` so active turns perform 0 disk writes.
 */
export class RosterStore {
  private readonly swarmDir: string;
  private readonly rosterFile: string;
  #title: string | null = null;
  #members: PersistedMember[] = [];
  #liveStates = new Map<string, LiveState>();
  #queue: Promise<void> = Promise.resolve();
  #temporaries = 0;
  #closed = false;
  #onChange: (() => void) | undefined;

  private constructor(swarmDir: string, onChange: (() => void) | undefined) {
    this.swarmDir = swarmDir;
    this.rosterFile = path.join(swarmDir, "roster.json");
    this.#onChange = onChange;
  }

  static async open(options: RosterStoreOptions): Promise<RosterStore> {
    const store = new RosterStore(options.swarmDir, options.onChange);
    await store.#load(options.coordinatorModel ?? null);
    return store;
  }

  get title(): string | null {
    return this.#title;
  }

  members(): readonly RosterMember[] {
    return this.#members.map((member) => this.#project(member));
  }

  get(name: string): RosterMember | undefined {
    const found = this.#members.find((member) => member.name === name);
    return found === undefined ? undefined : this.#project(found);
  }

  /** Update in-memory live state (`spawning | working | waiting`) with zero disk writes. */
  setLiveState(name: string, state: LiveState): void {
    if (this.#closed) return;
    const member = this.#members.find((entry) => entry.name === name);
    if (member === undefined || member.status !== "active") return;
    if (this.#liveStates.get(name) === state) return;
    this.#liveStates.set(name, state);
    this.#notify();
  }

  async add(input: AddMemberInput): Promise<RosterMember> {
    validateName(input.name);
    return this.#commit(
      (draft) => {
        const spawner = draft.members.find((member) => member.name === input.spawner);
        if (spawner === undefined) {
          throw new Error(
            `unknown spawner "${clipText(input.spawner)}" for "${clipText(input.name)}"`,
          );
        }
        // Checked again here, atomically with the write: the caller may have been killed while
        // its spawn was awaiting a model.
        if (spawner.status !== "active") {
          throw new Error(
            `spawner "${spawner.name}" is ${spawner.status} and cannot add "${input.name}"`,
          );
        }
        if (spawner.depth + 1 > DEFAULT_MAX_DEPTH) {
          throw new Error(
            `"${spawner.name}" may not spawn "${input.name}" at depth ${spawner.depth + 1}: maxDepth is ${DEFAULT_MAX_DEPTH}`,
          );
        }
        const existingIndex = draft.members.findIndex((member) => member.name === input.name);
        if (existingIndex >= 0) {
          const existing = draft.members[existingIndex];
          if (existing.status !== "killed") {
            throw new Error(`member "${clipText(input.name)}" already exists`);
          }
          if (existing.workspaceRecord?.cleanupPending === true) {
            throw new Error(
              `cannot reuse killed member name "${input.name}": workspace cleanup is still pending at "${existing.workspaceRecord.path}"`,
            );
          }
          // Authority is by name, so a reused name would inherit the dead member's helpers.
          const helpers = draft.members.filter(
            (member) => member.spawner === input.name && member.status !== "killed",
          );
          if (helpers.length > 0) {
            throw new Error(
              `cannot reuse killed member name "${input.name}": kill its helpers first (${helpers.map((member) => member.name).join(", ")})`,
            );
          }
          draft.members.splice(existingIndex, 1);
        }
        const member: PersistedMember = {
          name: input.name,
          status: "active",
          model: input.model ?? null,
          spawner: spawner.name,
          depth: spawner.depth + 1,
          sessionFile: null,
          workspaceRecord:
            input.workspaceRecord === undefined ? null : { ...input.workspaceRecord },
          parkedOn: null,
          parkedMode: null,
          ...(input.spawnSeq !== undefined ? { spawnSeq: input.spawnSeq } : {}),
        };
        draft.members.push(member);
        return copyPersisted(member);
      },
      (member) => {
        this.#liveStates.set(member.name, "spawning");
      },
    ).then((member) => this.#project(member));
  }

  async update(name: string, patch: RosterPatch): Promise<RosterMember> {
    return this.#commit(
      (draft) => {
        const target = draft.members.find((member) => member.name === name);
        if (target === undefined) throw new Error(`unknown member "${clipText(name)}"`);
        if (
          target.name === COORDINATOR &&
          patch.status !== undefined &&
          patch.status !== "active"
        ) {
          throw new Error("the coordinator record's status cannot be changed");
        }
        if (target.status === "killed") {
          if (patch.status !== undefined && patch.status !== "killed") {
            throw new Error(`killed member "${name}" cannot transition to "${patch.status}"`);
          }
          if (
            patch.model !== undefined ||
            patch.sessionFile !== undefined ||
            patch.parkedOn !== undefined ||
            patch.parkedMode !== undefined ||
            patch.unbriefedSeq !== undefined
          ) {
            throw new Error(`killed member "${name}" cannot be modified`);
          }
        }
        if (patch.status !== undefined) target.status = patch.status;
        if (patch.model !== undefined) target.model = patch.model;
        if (patch.sessionFile !== undefined) target.sessionFile = patch.sessionFile;
        if (patch.workspaceRecord !== undefined) {
          target.workspaceRecord =
            patch.workspaceRecord === null ? null : { ...patch.workspaceRecord };
        }
        if (patch.parkedOn !== undefined) target.parkedOn = patch.parkedOn;
        if (patch.parkedMode !== undefined) target.parkedMode = patch.parkedMode;
        if (patch.unbriefedSeq === null) delete target.unbriefedSeq;
        else if (patch.unbriefedSeq !== undefined) target.unbriefedSeq = patch.unbriefedSeq;
        return copyPersisted(target);
      },
      (target) => {
        if (target.status !== "active") this.#liveStates.delete(name);
        else if (patch.liveState !== undefined) this.#liveStates.set(name, patch.liveState);
      },
    ).then((member) => this.#project(member));
  }

  async persistShutdown(
    updates: readonly {
      name: string;
      parkedOn: number | null;
      parkedMode: ParkedMode | null;
      readSeq?: number;
    }[],
  ): Promise<void> {
    if (updates.length === 0) return;
    const byName = new Map(updates.map((entry) => [entry.name, entry]));
    await this.#commit(
      (draft) => {
        for (const member of draft.members) {
          const entry = byName.get(member.name);
          if (entry === undefined || member.status === "killed") {
            continue;
          }
          if (member.name !== COORDINATOR) {
            member.status = "stopped";
          }
          member.parkedOn = entry.parkedOn;
          member.parkedMode = entry.parkedMode;
          if (entry.readSeq !== undefined) {
            member.readSeq = normalizeReadSeq(entry.readSeq);
          }
        }
      },
      () => {
        for (const name of byName.keys()) {
          if (name !== COORDINATOR) this.#liveStates.delete(name);
        }
      },
    );
  }

  async healCrashedWorkers(): Promise<void> {
    const crashed = this.#members.some(
      (member) => member.name !== COORDINATOR && member.status === "active",
    );
    if (!crashed) return;
    await this.#commit(
      (draft) => {
        for (const member of draft.members) {
          if (member.name === COORDINATOR || member.status !== "active") continue;
          member.status = "stopped";
          member.parkedOn = null;
          member.parkedMode = null;
        }
      },
      () => {
        for (const member of this.#members) {
          if (member.name !== COORDINATOR && member.status === "stopped") {
            this.#liveStates.delete(member.name);
          }
        }
      },
    );
  }

  async remove(name: string): Promise<void> {
    if (name === COORDINATOR) throw new Error("the coordinator record cannot be removed");
    await this.#commit(
      (draft) => {
        const index = draft.members.findIndex((member) => member.name === name);
        if (index < 0) throw new Error(`unknown member "${clipText(name)}"`);
        draft.members.splice(index, 1);
      },
      () => {
        this.#liveStates.delete(name);
      },
    );
  }

  async setTitle(title: string): Promise<string> {
    const trimmed = title.trim().slice(0, MAX_TITLE_CHARS);
    if (trimmed === "") throw new Error("the swarm title must not be empty");
    await this.#commit((draft) => {
      draft.title = trimmed;
    });
    return trimmed;
  }

  #project(member: PersistedMember): RosterMember {
    const copied = copyPersisted(member);
    const state: RosterState =
      copied.status === "active"
        ? (this.#liveStates.get(copied.name) ??
          (copied.name === COORDINATOR ? "waiting" : "spawning"))
        : copied.status;
    return { ...copied, state };
  }

  #notify(): void {
    try {
      this.#onChange?.();
    } catch {
      // Observers must not fail roster updates.
    }
  }

  async #load(coordinatorModel: string | null): Promise<void> {
    let contents: string;
    try {
      contents = await readFile(this.rosterFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#members = [coordinatorRecord(coordinatorModel)];
        this.#liveStates.set(COORDINATOR, "waiting");
        return;
      }
      throw new Error(`roster read failed at ${this.rosterFile}: ${detail(error)}`, {
        cause: error,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch (error) {
      throw new Error(`${this.rosterFile} is not valid JSON: ${detail(error)}`, { cause: error });
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${this.rosterFile}: the roster must be a JSON object`);
    }
    const doc = parsed as { title?: unknown; members?: unknown };
    if (doc.title !== undefined && doc.title !== null && typeof doc.title !== "string") {
      throw new Error(`${this.rosterFile}: title must be a string or null`);
    }
    if (!Array.isArray(doc.members)) {
      throw new Error(`${this.rosterFile}: members must be an array`);
    }

    const members = doc.members.map((raw, index) => parseMember(raw, index, this.rosterFile));
    const seen = new Set<string>();
    for (const member of members) {
      if (seen.has(member.name)) {
        throw new Error(`${this.rosterFile}: duplicate member name "${member.name}"`);
      }
      seen.add(member.name);
    }

    const seat = members.find((member) => member.name === COORDINATOR);
    if (seat !== undefined) {
      if (seat.status !== "active" || seat.depth !== 0 || seat.spawner !== null) {
        throw new Error(
          `${this.rosterFile}: the coordinator record must be active at depth 0 with no spawner`,
        );
      }
      this.#members = [seat, ...members.filter((member) => member !== seat)];
    } else {
      this.#members = [coordinatorRecord(coordinatorModel), ...members];
    }
    this.#title = typeof doc.title === "string" ? doc.title.slice(0, MAX_TITLE_CHARS) : null;
    this.#liveStates.set(COORDINATOR, "waiting");
    for (const member of this.#members) {
      if (member.name !== COORDINATOR && member.status === "active") {
        this.#liveStates.set(member.name, "working");
      }
    }
  }

  /** Stops every later durable write; late runtime/spawn handlers cannot recreate the swarm dir. */
  close(): void {
    this.#closed = true;
  }

  /** Resolves after every roster write queued so far has settled (failures included). */
  async flush(): Promise<void> {
    let queue = this.#queue;
    for (;;) {
      await queue;
      await Promise.resolve();
      if (this.#queue === queue) return;
      queue = this.#queue;
    }
  }

  #commit<T>(change: (draft: Draft) => T, afterApply?: (result: T) => void): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("the roster is closed"));
    const run = this.#queue.then(async () => {
      const draft: Draft = {
        title: this.#title,
        members: this.#members.map(copyPersisted),
      };
      const result = change(draft);
      await this.#write(draft);
      this.#title = draft.title;
      this.#members = draft.members;
      afterApply?.(result);
      this.#notify();
      return result;
    });
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #write(draft: Draft): Promise<void> {
    this.#temporaries += 1;
    const temporary = `${this.rosterFile}.${process.pid}.${this.#temporaries}.tmp`;
    let handle: Awaited<ReturnType<typeof openFile>> | undefined;
    try {
      try {
        handle = await openFile(temporary, "w");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(this.swarmDir, { recursive: true });
        handle = await openFile(temporary, "w");
      }
      await handle.write(
        `${JSON.stringify({ title: draft.title, members: draft.members }, null, 2)}\n`,
      );
      await handle.sync();
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(temporary).catch(() => undefined);
      throw new Error(`roster write failed at ${this.rosterFile}: ${detail(error)}`, {
        cause: error,
      });
    }
    await handle.close().catch(() => undefined);
    try {
      await rename(temporary, this.rosterFile);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw new Error(`roster write failed at ${this.rosterFile}: ${detail(error)}`, {
        cause: error,
      });
    }
  }
}
