import type { Component, TUI } from "@earendil-works/pi-tui";
import type { TranscriptMessage } from "../runtime/worker-runtime.ts";
import type { Paint, TranscriptSource } from "./overview.ts";

export type MessageLabel = "brief" | "wake" | "model switch" | "monitor tick";

export interface TranscriptSettings {
  hideThinkingBlock: boolean;
  outputPad: number;
  codeBlockIndent: string;
  showImages: boolean;
  imageWidthCells: number;
}

export interface HistoryOptions {
  cwd: string;
  settings: TranscriptSettings;
  tui: TUI;
}

export const messageLabel = (_text: string): MessageLabel | undefined => {
  throw new Error("not implemented");
};

export const transcriptSettings = (_settings: unknown): TranscriptSettings => {
  throw new Error("not implemented");
};

/** Components for a message list, Spacers and kind labels included. */
export const historyComponents = (
  _messages: readonly TranscriptMessage[],
  _options: HistoryOptions,
): Component[] => {
  throw new Error("not implemented");
};

export interface TranscriptKeybindings {
  matches(data: string, id: string): boolean;
  getKeys(id: string): readonly string[];
}

export interface TranscriptViewOptions {
  name: string;
  source: TranscriptSource;
  tui: TUI;
  paint: Paint;
  keybindings: TranscriptKeybindings;
  settings: TranscriptSettings;
  fill?: boolean;
}

export class TranscriptView implements Component {
  constructor(_options: TranscriptViewOptions) {
    throw new Error("not implemented");
  }

  /** Resolves once a pending file read has landed. */
  settled(): Promise<void> {
    throw new Error("not implemented");
  }

  components(): readonly Component[] {
    throw new Error("not implemented");
  }

  /** Re-checks the member's source; called synchronously on every watch callback. */
  check(): void {
    throw new Error("not implemented");
  }

  render(_width: number): readonly string[] {
    throw new Error("not implemented");
  }

  handleInput(_data: string): void {
    throw new Error("not implemented");
  }

  invalidate(): void {
    throw new Error("not implemented");
  }

  dispose(): void {
    throw new Error("not implemented");
  }
}
