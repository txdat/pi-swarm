export type MemberState = "working" | "waiting" | "stopped" | "killed";

export type MemberRole = "coordinator" | "worker" | "monitor";

export interface BoardMember {
  name: string;
  role: MemberRole;
  state: MemberState;
  model: string | null;
  channels: string[];
}

export interface BoardPost {
  seq: number;
  ts: string;
  member: string;
  channel: string;
  text: string;
  mentions: string[];
}

export interface PostReceipt {
  seq: number;
  mentions: string[];
  warnings: string[];
}

export interface RosterRow {
  name: string;
  state: MemberState;
  role: MemberRole;
  model: string | null;
  parkedOn: number | null;
  readSeq: number;
  lastPostSeq: number;
  channels: string[];
}

export type ReadBoardResult =
  | { kind: "posts"; posts: BoardPost[] }
  | { kind: "roster"; members: RosterRow[]; killedCount: number };

export type WaitResult =
  | { status: "unread"; posts: BoardPost[] }
  | { status: "parked"; since: number; mentionsOnly: boolean };

export interface PostInput {
  member: string;
  text: string;
  channel?: string;
}

export interface ReadBoardInput {
  member: string;
  since?: number;
  limit?: number;
  seqs?: number[];
  channel?: string;
  status?: boolean;
}

export interface WaitInput {
  member: string;
  since: number;
  mentionsOnly?: boolean;
}

export interface BoardStoreOptions {
  swarmDir: string;
  members(): readonly BoardMember[];
  onWake?(member: string, posts: BoardPost[]): void;
}

export class BoardWriteError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "BoardWriteError";
  }
}

export class BoardStore {
  static async open(_options: BoardStoreOptions): Promise<BoardStore> {
    throw new Error("not implemented");
  }

  async postMessage(_input: PostInput): Promise<PostReceipt> {
    throw new Error("not implemented");
  }

  readBoard(_input: ReadBoardInput): ReadBoardResult {
    throw new Error("not implemented");
  }

  wait(_input: WaitInput): WaitResult {
    throw new Error("not implemented");
  }

  unregisterWait(_member: string): void {
    throw new Error("not implemented");
  }

  async close(): Promise<void> {
    throw new Error("not implemented");
  }
}
