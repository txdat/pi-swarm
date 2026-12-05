import { mkdir, open as openFile, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { MemberRole } from "../board/board-store.ts";
import type { WorkspaceRecord } from "../workspace/workspace-manager.ts";
import { SwarmError } from "./errors.ts";
import { validateName } from "./names.ts";

/** A member's lifecycle state; `spawning` exists only before its session does. */
export type RosterState = "spawning" | "working" | "waiting" | "stopped" | "killed";

export interface RosterMember {
  name: string;
  role: MemberRole;
  state: RosterState;
  model: string | null;
  channels: string[];
  spawner: string | null;
  depth: number;
  sessionFile: string | null;
  workspaceRecord: WorkspaceRecord | null;
  readSeq: number;
  lastPostSeq: number;
  parkedOn: number | null;
}

/** The member fields `update` may change; identity, role, spawner, and depth are fixed at `add`. */
export interface RosterPatch {
  state?: RosterState;
  model?: string | null;
  channels?: readonly string[];
  sessionFile?: string | null;
  workspaceRecord?: WorkspaceRecord | null;
  readSeq?: number;
  lastPostSeq?: number;
  parkedOn?: number | null;
}

export interface AddMemberInput {
  name: string;
  role?: MemberRole;
  spawner: string;
  model?: string | null;
  channels?: readonly string[];
}

export interface RosterStoreOptions {
  swarmDir: string;
  coordinatorModel?: string | null;
  /**
   * Called after a mutation is durable and applied in memory, never before. A throw is swallowed:
   * the roster is already written, so an observer cannot turn it into a failed mutation.
   */
  onChange?: () => void;
}

const COORDINATOR = "coordinator";
const MAIN_CHANNEL = "main";
const STATES: readonly RosterState[] = ["spawning", "working", "waiting", "stopped", "killed"];
const ROLES: readonly MemberRole[] = ["coordinator", "worker", "monitor"];
const MODES: readonly WorkspaceRecord["mode"][] = ["inherit", "share", "branch"];

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const coordinatorRecord = (model: string | null): RosterMember => ({
  name: COORDINATOR,
  role: "coordinator",
  state: "working",
  model,
  channels: [MAIN_CHANNEL],
  spawner: null,
  depth: 0,
  sessionFile: null,
  workspaceRecord: null,
  readSeq: 0,
  lastPostSeq: 0,
  parkedOn: null,
});

const copy = (member: RosterMember): RosterMember => ({
  ...member,
  channels: [...member.channels],
  workspaceRecord: member.workspaceRecord === null ? null : { ...member.workspaceRecord },
});

const isCounter = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const isOptionalCounter = (value: unknown): value is number | undefined =>
  value === undefined || isCounter(value);

const parseChannels = (value: unknown, where: string): string[] => {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((channel) => typeof channel !== "string" || channel === "")
  ) {
    throw new SwarmError(`${where}: channels must be a non-empty array of names`);
  }
  return [...(value as string[])];
};

const parseWorkspace = (value: unknown, where: string): WorkspaceRecord | null => {
  if (value === null) return null;
  if (typeof value !== "object" || value === undefined) {
    throw new SwarmError(`${where}: workspaceRecord must be an object or null`);
  }
  const record = value as Record<string, unknown>;
  if (!MODES.includes(record.mode as WorkspaceRecord["mode"])) {
    throw new SwarmError(`${where}: workspaceRecord.mode must be inherit, share, or branch`);
  }
  if (typeof record.path !== "string" || typeof record.managed !== "boolean") {
    throw new SwarmError(`${where}: workspaceRecord needs a string path and a boolean managed`);
  }
  if (typeof record.cleanupPending !== "boolean") {
    throw new SwarmError(`${where}: workspaceRecord.cleanupPending must be a boolean`);
  }
  if (record.repoRoot !== null && typeof record.repoRoot !== "string") {
    throw new SwarmError(`${where}: workspaceRecord.repoRoot must be a string or null`);
  }
  return {
    mode: record.mode as WorkspaceRecord["mode"],
    path: record.path,
    managed: record.managed,
    cleanupPending: record.cleanupPending,
    repoRoot: record.repoRoot,
  };
};

/** One persisted member, validated field by field so a corrupt file names what is wrong. */
const parseMember = (raw: unknown, index: number, where: string): RosterMember => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new SwarmError(`${where}: member ${index + 1} must be an object`);
  }
  const member = raw as Record<string, unknown>;
  if (typeof member.name !== "string") {
    throw new SwarmError(`${where}: member ${index + 1} has no string name`);
  }
  try {
    validateName(member.name);
  } catch (error) {
    if (member.role !== "coordinator") {
      throw new SwarmError(
        `${where}: member ${index + 1} has an invalid name: ${detail(error)}`,
        error,
      );
    }
  }
  const at = `${where}: member "${member.name}"`;
  if (!ROLES.includes(member.role as MemberRole)) {
    throw new SwarmError(`${at} has an unknown role`);
  }
  // The coordinator's own name is reserved to it: a row claiming the role under another name is
  // corrupt, and no other role may take the reserved name.
  if (member.role === "coordinator" && member.name !== COORDINATOR) {
    throw new SwarmError(
      `${at}: member ${index + 1} has name "${member.name}", which cannot hold the coordinator role`,
    );
  }
  if (!STATES.includes(member.state as RosterState)) {
    throw new SwarmError(`${at} has an unknown state`);
  }
  if (member.model !== null && typeof member.model !== "string") {
    throw new SwarmError(`${at} has a non-string model`);
  }
  if (member.sessionFile !== null && typeof member.sessionFile !== "string") {
    throw new SwarmError(`${at} has a non-string sessionFile`);
  }
  if (member.spawner !== null && typeof member.spawner !== "string") {
    throw new SwarmError(`${at} has a non-string spawner`);
  }
  if (!isCounter(member.depth)) throw new SwarmError(`${at} has an invalid depth`);
  if (!isCounter(member.readSeq)) throw new SwarmError(`${at} has an invalid readSeq`);
  if (!isCounter(member.lastPostSeq)) throw new SwarmError(`${at} has an invalid lastPostSeq`);
  if (member.parkedOn !== null && !isCounter(member.parkedOn)) {
    throw new SwarmError(`${at} has an invalid parkedOn`);
  }
  return {
    name: member.name,
    role: member.role as MemberRole,
    state: member.state as RosterState,
    model: (member.model as string | null) ?? null,
    channels: parseChannels(member.channels, at),
    spawner: (member.spawner as string | null) ?? null,
    depth: member.depth,
    sessionFile: (member.sessionFile as string | null) ?? null,
    workspaceRecord: parseWorkspace(member.workspaceRecord, at),
    readSeq: member.readSeq,
    lastPostSeq: member.lastPostSeq,
    parkedOn: (member.parkedOn as number | null) ?? null,
  };
};

const checkPatch = (patch: RosterPatch): void => {
  const at = "roster update";
  if (patch.state !== undefined && !STATES.includes(patch.state)) {
    throw new SwarmError(`${at}: unknown state "${String(patch.state)}"`);
  }
  if (patch.model !== undefined && patch.model !== null && typeof patch.model !== "string") {
    throw new SwarmError(`${at}: model must be a string or null`);
  }
  if (
    patch.sessionFile !== undefined &&
    patch.sessionFile !== null &&
    typeof patch.sessionFile !== "string"
  ) {
    throw new SwarmError(`${at}: sessionFile must be a string or null`);
  }
  if (patch.channels !== undefined) parseChannels(patch.channels, at);
  if (patch.workspaceRecord !== undefined) parseWorkspace(patch.workspaceRecord, at);
  if (!isOptionalCounter(patch.readSeq)) throw new SwarmError(`${at}: readSeq must be a counter`);
  if (!isOptionalCounter(patch.lastPostSeq))
    throw new SwarmError(`${at}: lastPostSeq must be a counter`);
  if (patch.parkedOn !== undefined && patch.parkedOn !== null && !isCounter(patch.parkedOn)) {
    throw new SwarmError(`${at}: parkedOn must be a counter or null`);
  }
};

interface Draft {
  title: string | null;
  members: RosterMember[];
}

/**
 * The swarm roster persisted as `<swarmDir>/roster.json`, the only writer of member state. Every
 * mutation is queued, written to a temporary file in the same directory, synced, renamed over the
 * roster, and only then applied in memory, so a failed write leaves the previous file and the
 * previous in-memory roster intact.
 */
export class RosterStore {
  private readonly swarmDir: string;
  private readonly rosterFile: string;
  #title: string | null = null;
  #members: RosterMember[] = [];
  #queue: Promise<void> = Promise.resolve();
  #temporaries = 0;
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
    return this.#members.map(copy);
  }

  get(name: string): RosterMember | undefined {
    const found = this.#members.find((member) => member.name === name);
    return found === undefined ? undefined : copy(found);
  }

  killedCount(): number {
    return this.#members.filter((member) => member.state === "killed").length;
  }

  async add(input: AddMemberInput): Promise<RosterMember> {
    validateName(input.name);
    const role = input.role ?? "worker";
    if (role === "coordinator") {
      throw new SwarmError('role "coordinator" cannot be added: the coordinator record is seeded');
    }
    if (role !== "worker" && role !== "monitor") {
      throw new SwarmError(`unknown role "${role}" for "${input.name}"`);
    }
    const channels =
      input.channels === undefined || input.channels.length === 0
        ? [MAIN_CHANNEL]
        : parseChannels(input.channels, `member "${input.name}"`);

    return this.#commit((draft) => {
      if (draft.members.some((member) => member.name === input.name)) {
        throw new SwarmError(`member "${input.name}" already exists`);
      }
      const spawner = draft.members.find((member) => member.name === input.spawner);
      if (spawner === undefined) {
        throw new SwarmError(`unknown spawner "${input.spawner}" for "${input.name}"`);
      }
      const member: RosterMember = {
        name: input.name,
        role,
        state: "spawning",
        model: input.model ?? null,
        channels,
        spawner: spawner.name,
        depth: spawner.depth + 1,
        sessionFile: null,
        workspaceRecord: null,
        readSeq: 0,
        lastPostSeq: 0,
        parkedOn: null,
      };
      draft.members.push(member);
      return copy(member);
    });
  }

  async update(name: string, patch: RosterPatch): Promise<RosterMember> {
    checkPatch(patch);
    return this.#commit((draft) => {
      const target = draft.members.find((member) => member.name === name);
      if (target === undefined) throw new SwarmError(`unknown member "${name}"`);
      if (target.role === "coordinator" && patch.state !== undefined) {
        throw new SwarmError(`the coordinator record's state cannot be changed`);
      }
      if (patch.state !== undefined) target.state = patch.state;
      if (patch.model !== undefined) target.model = patch.model;
      if (patch.channels !== undefined) target.channels = parseChannels(patch.channels, name);
      if (patch.sessionFile !== undefined) target.sessionFile = patch.sessionFile;
      if (patch.workspaceRecord !== undefined) {
        target.workspaceRecord =
          patch.workspaceRecord === null ? null : { ...patch.workspaceRecord };
      }
      if (patch.readSeq !== undefined) target.readSeq = patch.readSeq;
      if (patch.lastPostSeq !== undefined) target.lastPostSeq = patch.lastPostSeq;
      if (patch.parkedOn !== undefined) target.parkedOn = patch.parkedOn;
      return copy(target);
    });
  }

  async remove(name: string): Promise<void> {
    return this.#commit((draft) => {
      const index = draft.members.findIndex((member) => member.name === name);
      if (index < 0) throw new SwarmError(`unknown member "${name}"`);
      if (draft.members[index].role === "coordinator") {
        throw new SwarmError(`the coordinator record cannot be removed`);
      }
      draft.members.splice(index, 1);
    });
  }

  async setTitle(title: string): Promise<string> {
    const trimmed = title.trim();
    if (trimmed === "") throw new SwarmError("the swarm title must not be empty");
    await this.#commit((draft) => {
      draft.title = trimmed;
    });
    return trimmed;
  }

  async #load(coordinatorModel: string | null): Promise<void> {
    // Reading only: open creates neither the directory nor the file, so a swarm that never mutates
    // its roster leaves nothing behind.
    let contents: string;
    try {
      contents = await readFile(this.rosterFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#members = [coordinatorRecord(coordinatorModel)];
        return;
      }
      throw new SwarmError(`roster read failed at ${this.rosterFile}: ${detail(error)}`, error);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch (error) {
      throw new SwarmError(`${this.rosterFile} is not valid JSON: ${detail(error)}`, error);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new SwarmError(`${this.rosterFile}: the roster must be a JSON object`);
    }
    const document = parsed as { title?: unknown; members?: unknown };
    if (
      document.title !== undefined &&
      document.title !== null &&
      typeof document.title !== "string"
    ) {
      throw new SwarmError(`${this.rosterFile}: title must be a string or null`);
    }
    if (!Array.isArray(document.members)) {
      throw new SwarmError(`${this.rosterFile}: members must be an array`);
    }
    const members = document.members.map((raw, index) => parseMember(raw, index, this.rosterFile));
    const seen = new Set<string>();
    for (const member of members) {
      if (seen.has(member.name)) {
        throw new SwarmError(`${this.rosterFile}: duplicate member name "${member.name}"`);
      }
      seen.add(member.name);
    }

    // The coordinator record is the sole holder of the coordinator role, and it is never killed,
    // stopped, renamed, or given a spawner; a file that says otherwise is corrupt, not authoritative.
    const seats = members.filter((member) => member.role === "coordinator");
    if (seats.length > 1) {
      throw new SwarmError(`${this.rosterFile}: more than one member holds the coordinator role`);
    }
    const seat = seats[0];
    if (seat !== undefined) {
      if (seat.name !== COORDINATOR) {
        throw new SwarmError(
          `${this.rosterFile}: member "${seat.name}" claims the coordinator role; only "${COORDINATOR}" may hold it`,
        );
      }
      if (seat.state !== "working" || seat.depth !== 0 || seat.spawner !== null) {
        throw new SwarmError(
          `${this.rosterFile}: the coordinator record must be working at depth 0 with no spawner`,
        );
      }
      // The coordinator always reads first, whatever position the file happened to store it in.
      this.#members = [seat, ...members.filter((member) => member !== seat)];
    } else {
      this.#members = [coordinatorRecord(coordinatorModel), ...members];
    }
    this.#title = typeof document.title === "string" ? document.title : null;
  }

  /**
   * Run one mutation under the write queue and apply it in memory only after its file is durable.
   * Validating inside the queue makes every decision use the state the previous write left behind,
   * so two concurrent mutations cannot each base a change on the same stale roster.
   */
  #commit<T>(change: (draft: Draft) => T): Promise<T> {
    const run = this.#queue.then(async () => {
      const draft: Draft = { title: this.#title, members: this.#members.map(copy) };
      const result = change(draft);
      await this.#write(draft);
      this.#title = draft.title;
      this.#members = draft.members;
      try {
        this.#onChange?.();
      } catch {
        // The roster is durable; an observer failure must not report the mutation as failed.
      }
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
      // The open of the temporary file is the operation that proves <swarmDir> missing, so the
      // directory is created only when that open fails with ENOENT and no directory creation is
      // attempted otherwise. A <swarmDir> replaced by a non-directory therefore surfaces the
      // open's own error, ENOTDIR, without any directory creation.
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
      throw new SwarmError(`roster write failed at ${this.rosterFile}: ${detail(error)}`, error);
    }
    // The temporary file is durable before the rename, so the roster is never a truncated document.
    await handle.close().catch(() => undefined);
    try {
      await rename(temporary, this.rosterFile);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw new SwarmError(`roster write failed at ${this.rosterFile}: ${detail(error)}`, error);
    }
  }
}
