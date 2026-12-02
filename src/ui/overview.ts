import type { BoardPost } from "../board/board-store.ts";
import type { RosterMember } from "../runtime/roster.ts";
import type { PlanView } from "./plan.ts";

export interface SwarmPanelSource {
  title(): string | null;
  members(): readonly RosterMember[];
  posts(limit: number): readonly BoardPost[];
  planFile: string;
  transcriptFile(member: string): string | undefined;
  baseDir: string;
}

export interface SwarmSnapshot {
  title: string | null;
  plan: PlanView | null;
  members: readonly RosterMember[];
  posts: readonly BoardPost[];
  transcript: readonly string[];
  selected: string | null;
  baseDir: string;
}

export interface RenderOptions {
  hyperlinks: boolean;
}

export const snapshotOf = (
  _source: SwarmPanelSource,
  _state: { plan?: PlanView | null; transcript?: readonly string[]; selected?: string | null } = {},
): SwarmSnapshot => {
  throw new Error("not implemented");
};

export const renderWidget = (_snapshot: SwarmSnapshot): string[] => {
  throw new Error("not implemented");
};

export const renderOverview = (
  _snapshot: SwarmSnapshot,
  _options: RenderOptions = { hyperlinks: false },
): string[] => {
  throw new Error("not implemented");
};

export const readTranscript = async (
  _file: string,
  _limit = 5,
): Promise<string[]> => {
  throw new Error("not implemented");
};
