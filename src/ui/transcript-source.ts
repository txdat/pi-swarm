import { readFile, stat } from "node:fs/promises";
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

/**
 * Reads a stopped or killed worker's saved session file, never writing to it. The active branch
 * comes from `buildSessionContext` over the parsed entries (a tail read cannot rebuild it: the
 * branch walks parent ids from the leaf and needs compaction entries that may sit far above the
 * tail). `parseSessionEntries` skips a half-written last line. The parse is cached per file by
 * `mtimeMs:size`, so a file that no longer changes is parsed once.
 */
export class TranscriptFileReader {
  #key: string | undefined;
  #result: FileTranscript | undefined;

  async read(file: string | undefined): Promise<FileTranscript> {
    if (file === undefined) return empty("no session file");
    try {
      const info = await stat(file);
      const key = `${file}:${info.mtimeMs}:${info.size}`;
      if (this.#key === key && this.#result !== undefined) return this.#result;
      const entries = parseSessionEntries(await readFile(file, "utf8"));
      const body = entries.filter((entry) => entry.type !== "session");
      // Only the newest messages are ever drawn, so only they are kept; the rest is a count.
      const all = buildSessionContext(body).messages;
      const hidden = Math.max(0, all.length - MAX_MESSAGES);
      const result: FileTranscript = { kind: "messages", messages: all.slice(hidden), hidden };
      this.#key = key;
      this.#result = result;
      return result;
    } catch (error) {
      if (isMissing(error)) return empty("session file removed");
      const message = error instanceof Error ? error.message : String(error);
      return empty(`could not read session file: ${message}`);
    }
  }
}
