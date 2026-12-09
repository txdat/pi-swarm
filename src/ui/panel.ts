import {
  type Component,
  getCapabilities,
  matchesKey,
  type Terminal,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import {
  FEED_POSTS,
  fileKey,
  type Paint,
  PLAIN,
  renderOverview,
  renderStatus,
  renderWidget,
  type SwarmPanelSource,
  type SwarmSnapshot,
} from "./overview.ts";
import type { PlanView } from "./plan.ts";
import type { TranscriptKeybindings, TranscriptSettings } from "./transcript.ts";

export interface SwarmPanelOptions {
  compact: boolean;
  tui: Pick<TUI, "requestRender"> & { terminal?: Pick<Terminal, "rows"> };
  done?: (result: undefined) => void;
  onStatus?: (text: string | undefined) => void;
  hyperlinks?: boolean;
  paint?: Paint;
  fill?: boolean;
  keybindings?: TranscriptKeybindings;
  settings?: TranscriptSettings;
}

const clip = (line: string, width: number): string =>
  width > 0 ? truncateToWidth(line, width) : line;

const PAGE_FALLBACK = 10;
const KEYBAR = "r refresh · PgUp/PgDn scroll · esc close";

/**
 * Reactive view behind the compact widget and `/swarm` overlay (0 polling timers: updates arrive
 * strictly through `source.watch`, and `plan.json` is gated behind an `mtimeMs:size` key).
 */
export class SwarmPanel implements Component {
  readonly #source: SwarmPanelSource;
  readonly #options: SwarmPanelOptions;
  #plan: PlanView | null = null;
  #planKey: string | undefined;
  #posts: SwarmSnapshot["posts"] = [];
  #scroll = 0;
  #unwatch: (() => void) | undefined;
  #refreshing = false;
  #again = false;
  #disposed = false;

  constructor(source: SwarmPanelSource, options: SwarmPanelOptions) {
    this.#source = source;
    this.#options = options;
    this.#unwatch = source.watch?.(() => this.#schedule());
  }

  #schedule(): void {
    if (this.#disposed) return;
    if (this.#refreshing) {
      this.#again = true;
      return;
    }
    this.#refreshing = true;
    void this.refresh().finally(() => {
      this.#refreshing = false;
      if (this.#disposed) return;
      this.#options.tui.requestRender();
      if (this.#again) {
        this.#again = false;
        this.#schedule();
      }
    });
  }

  /** Resolves once the open transcript's pending file read has landed. */
  settled(): Promise<void> {
    throw new Error("not implemented");
  }

  async refresh(): Promise<void> {
    if (this.#disposed) return;
    const plan = this.#options.compact ? null : await this.#refreshPlan();
    if (this.#disposed) return;
    const posts = this.#source.posts(FEED_POSTS);
    this.#plan = plan;
    this.#posts = posts;
    this.#options.onStatus?.(renderStatus(this.#snapshot()));
  }

  async #refreshPlan(): Promise<PlanView | null> {
    const key = await fileKey(this.#source.planFile);
    if (this.#planKey === key) return this.#plan;
    const plan = await this.#source.plan();
    this.#planKey = key;
    return plan;
  }

  #snapshot(): SwarmSnapshot {
    return {
      title: this.#source.title(),
      plan: this.#plan,
      members: this.#source.members(),
      posts: this.#posts,
      baseDir: this.#source.baseDir,
    };
  }

  render(width: number): readonly string[] {
    const snapshot = this.#snapshot();
    if (this.#options.compact) return renderWidget(snapshot).map((line) => clip(line, width));
    const paint = this.#options.paint ?? PLAIN;
    const body = renderOverview(snapshot, {
      hyperlinks: this.#options.hyperlinks ?? getCapabilities().hyperlinks,
      paint,
    });
    const footer = [paint.fg("dim", KEYBAR)];
    const rows = this.#options.tui.terminal?.rows;
    const room = rows === undefined ? body.length : Math.max(0, rows - footer.length);
    const scrollable = body.length > room;
    const viewport = Math.min(body.length, scrollable ? Math.max(0, room - 1) : room);
    const maxScroll = Math.max(0, body.length - viewport);
    this.#scroll = Math.min(Math.max(0, this.#scroll), maxScroll);
    const start = this.#scroll;
    const end = Math.min(body.length, start + viewport);
    const lines = body.slice(start, end);
    if (scrollable && viewport > 0) {
      lines.push(paint.fg("dim", `lines ${start + 1}-${end} of ${body.length} · PgUp/PgDn`));
    }
    lines.push(...footer);
    const clipped = lines.map((line) => clip(line, width));
    if (this.#options.fill === true && rows !== undefined) {
      while (clipped.length < rows) clipped.push("");
    }
    return clipped;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "r")) {
      this.#planKey = undefined;
      this.#schedule();
      return;
    }
    if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      const rows = this.#options.tui.terminal?.rows;
      const size = rows === undefined ? PAGE_FALLBACK : Math.max(1, rows - 1);
      this.#scroll = Math.max(0, this.#scroll + (matchesKey(data, "pageUp") ? -size : size));
      this.#options.tui.requestRender();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      this.#scroll = Math.max(0, this.#scroll + (matchesKey(data, "up") ? -1 : 1));
      this.#options.tui.requestRender();
      return;
    }
    if (matchesKey(data, "escape")) {
      this.#options.done?.(undefined);
    }
  }

  invalidate(): void {}

  dispose(): void {
    this.#disposed = true;
    this.#unwatch?.();
    this.#unwatch = undefined;
  }
}
