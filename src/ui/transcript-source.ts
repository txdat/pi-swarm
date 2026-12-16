import { type FileHandle, open } from "node:fs/promises";
import { buildSessionContext, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import type { TranscriptMessage } from "../runtime/worker-runtime.ts";

/** How many of a worker's newest messages a transcript view keeps. */
export const MAX_MESSAGES = 200;

export type FileTranscript =
  | {
      kind: "messages";
      messages: TranscriptMessage[];
      /** Earlier messages left out; `undefined` when some are but their count was never read. */
      hidden: number | undefined;
    }
  | { kind: "empty"; reason: string };

const empty = (reason: string): FileTranscript => ({
  kind: "empty",
  reason: `no transcript (${reason})`,
});

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";

/** The first read covers the file's last 256 KB; each widening doubles it, up to the whole file. */
const FIRST_WINDOW = 256 * 1024;

type Entry = Exclude<ReturnType<typeof parseSessionEntries>[number], { type: "session" }>;

/**
 * Whether the entries read from a file's end rebuild the active branch exactly as the whole file
 * would. Mirrors Pi's own walk: the leaf is the last entry and the branch follows parent ids.
 * - `exact`: the walk reaches the root, or the latest compaction on it keeps nothing from above
 *   the read (Pi drops everything before its first kept entry anyway).
 * - `cut`: the walk leaves the read with no compaction on it; what was read is the branch's newest
 *   part, but the number of messages above it is unknown.
 * - `widen`: the latest compaction keeps entries from above the read, so the read must grow.
 */
const readEndState = (entries: readonly Entry[]): "exact" | "cut" | "widen" | "cycle" => {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const path: Entry[] = [];
  const visited = new Set<string>();
  for (let current = entries.at(-1); current !== undefined; ) {
    if (visited.has(current.id)) return "cycle";
    visited.add(current.id);
    path.push(current);
    if (!current.parentId) return "exact";
    current = byId.get(current.parentId);
  }
  // `path` runs from the leaf back, so the first compaction found is the latest one.
  const compaction = path.find((entry) => entry.type === "compaction");
  if (compaction === undefined) return "cut";
  const kept = compaction.firstKeptEntryId as string | null;
  return kept === null || path.some((entry) => entry.id === kept) ? "exact" : "widen";
};

/**
 * Reads a stopped or killed worker's saved session file, never writing to it. Only the file's end
 * is parsed: its last 256 KB first, doubling until the newest 200 messages are certain, so a long
 * session costs a few milliseconds instead of a whole-file parse. The active branch comes from
 * Pi's own `buildSessionContext` over the entries read (it stops at a parent it was not given).
 * When the read never reaches the branch's root, the count of earlier messages is unknown and
 * reported as `undefined`. `parseSessionEntries` skips a half-written last line and the partial
 * first line of a window. The result is cached per file by `mtimeMs:size`.
 */
export class TranscriptFileReader {
  #key: string | undefined;
  #result: FileTranscript | undefined;

  async read(file: string | undefined): Promise<FileTranscript> {
    if (file === undefined) return empty("no session file");
    try {
      const handle = await open(file, "r");
      try {
        const info = await handle.stat();
        const key = `${file}:${info.mtimeMs}:${info.size}`;
        if (this.#key === key && this.#result !== undefined) return this.#result;
        const result = await readEnd(handle, info.size);
        this.#key = key;
        this.#result = result;
        return result;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isMissing(error)) return empty("session file removed");
      const message = error instanceof Error ? error.message : String(error);
      return empty(`could not read session file: ${message}`);
    }
  }
}

const readEnd = async (handle: FileHandle, size: number): Promise<FileTranscript> => {
  for (let window = FIRST_WINDOW; ; window *= 2) {
    const length = Math.min(size, window);
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(
        buffer,
        filled,
        length - filled,
        size - length + filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const whole = length === size;
    let text = buffer.toString("utf8", 0, filled);
    // A window starts mid-line; drop up to the first newline so only whole lines are parsed.
    if (!whole) text = text.slice(text.indexOf("\n") + 1);
    const entries = parseSessionEntries(text).filter(
      (entry): entry is Entry => entry.type !== "session",
    );
    // Checked before Pi's own walk, which follows parent links without a cycle guard.
    const state = readEndState(entries);
    if (state === "cycle") return empty("could not read session file: its entries link in a cycle");
    const messages = buildSessionContext(entries).messages;
    if (whole || state === "exact") {
      const hidden = Math.max(0, messages.length - MAX_MESSAGES);
      return { kind: "messages", messages: messages.slice(hidden), hidden };
    }
    if (state === "cut" && messages.length >= MAX_MESSAGES) {
      return { kind: "messages", messages: messages.slice(-MAX_MESSAGES), hidden: undefined };
    }
  }
};
