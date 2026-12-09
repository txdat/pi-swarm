import type { TranscriptMessage } from "../runtime/worker-runtime.ts";

export type FileTranscript =
  | { kind: "messages"; messages: TranscriptMessage[] }
  | { kind: "empty"; reason: string };

export class TranscriptFileReader {
  read(_file: string | undefined): Promise<FileTranscript> {
    throw new Error("not implemented");
  }
}
