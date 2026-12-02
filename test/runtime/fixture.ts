import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RosterMember } from "../../src/runtime/roster.ts";

export interface SwarmFixture {
  /** The temp directory holding the uncreated swarm directory. */
  base: string;
  swarmDir: string;
  rosterFile: string;
  cleanup: () => Promise<void>;
}

/** A temp base with an uncreated `<base>/swarm`, the directory the roster may create on first write. */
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
  return {
    name,
    role: "worker",
    state: "working",
    model: null,
    channels: ["main"],
    spawner: "coordinator",
    depth: 1,
    sessionFile: null,
    workspaceRecord: null,
    readSeq: 0,
    lastPostSeq: 0,
    parkedOn: null,
    ...overrides,
  };
}

export function coordinator(overrides: Partial<RosterMember> = {}): RosterMember {
  return member("coordinator", { role: "coordinator", spawner: null, depth: 0, ...overrides });
}

export async function readRoster(file: string): Promise<{
  title: string | null;
  members: RosterMember[];
}> {
  return JSON.parse(await readFile(file, "utf8")) as {
    title: string | null;
    members: RosterMember[];
  };
}
