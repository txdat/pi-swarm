import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PersistedMember, RosterMember } from "../../src/runtime/roster.ts";

export interface SwarmFixture {
  base: string;
  swarmDir: string;
  rosterFile: string;
  cleanup: () => Promise<void>;
}

export async function createSwarmFixture(): Promise<SwarmFixture> {
  const base = await mkdtemp(path.join(tmpdir(), "pi-swarm-runtime-"));
  const swarmDir = path.join(base, "swarm");
  return {
    base,
    swarmDir,
    rosterFile: path.join(swarmDir, "roster.json"),
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

export function member(name: string, overrides: Partial<RosterMember> = {}): RosterMember {
  const state = overrides.state ?? "working";
  const status = overrides.status ?? (state === "stopped" || state === "killed" ? state : "active");
  return {
    name,
    status,
    state,
    model: null,
    spawner: "coordinator",
    depth: 1,
    sessionFile: null,
    workspaceRecord: null,
    parkedOn: null,
    parkedMode: null,
    ...overrides,
  };
}

export function coordinator(overrides: Partial<RosterMember> = {}): RosterMember {
  return member("coordinator", { spawner: null, depth: 0, state: "waiting", ...overrides });
}

export async function readRoster(file: string): Promise<{
  title: string | null;
  members: PersistedMember[];
}> {
  return JSON.parse(await readFile(file, "utf8")) as {
    title: string | null;
    members: PersistedMember[];
  };
}
