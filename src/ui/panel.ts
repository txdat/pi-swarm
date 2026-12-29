import {
  type Component,
  getCapabilities,
  matchesKey,
  type Terminal,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import {
  BANNER_MIN_ROWS,
  BANNER_MIN_WIDTH,
  FEED_POSTS,
  fileKey,
  layoutOverview,
  type Paint,
  PLAIN,
  renderStatus,
  renderWidget,
  type SwarmPanelSource,
  type SwarmSnapshot,
  selectableNames,
} from "./overview.ts";
import type { PlanView } from "./plan.ts";
import {
  type TranscriptKeybindings,
  type TranscriptSettings,
  TranscriptView,
  transcriptSettings,
} from "./transcript.ts";

export interface SwarmPanelOptions {
  compact: boolean;
  tui: Pick<TUI, "requestRender"> & { terminal?: Pick<Terminal, "rows"> };
  done?: (result: undefined) => void;
  onStatus?: (text: string | undefined) => void;
  hyperlinks?: boolean;
  /** Show the Sierpinski π banner in the overview; off by default. */
  banner?: boolean;
  paint?: Paint;
  fill?: boolean;
  keybindings?: TranscriptKeybindings;
  settings?: TranscriptSettings;
}

const clip = (line: string, width: number): string =>
  width > 0 ? truncateToWidth(line, width) : line;

const PAGE_FALLBACK = 10;
const KEYBAR = "↑↓ select · enter transcript · r refresh · esc close";
const NO_KEYS: TranscriptKeybindings = { matches: () => false, getKeys: () => [] };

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
  #width: number | undefined;
  #unwatch: (() => void) | undefined;
  #selected: string | undefined;
  #view: TranscriptView | undefined;
  #refreshing = false;
  #again = false;
  #disposed = false;

  constructor(source: SwarmPanelSource, options: SwarmPanelOptions) {
    this.#source = source;
    this.#options = options;
    this.#unwatch = source.watch?.(() => {
      // Synchronous, ahead of the coalesced refresh: an open transcript must see a kill or a
      // revival before any later one can overwrite it.
      this.#view?.check();
      this.#schedule();
    });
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
    return this.#view?.settled() ?? Promise.resolve();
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

  #showBanner(): boolean {
    if (this.#options.banner !== true) return false;
    const rows = this.#options.tui.terminal?.rows;
    return (
      rows !== undefined &&
      rows >= BANNER_MIN_ROWS &&
      (this.#width === undefined || this.#width >= BANNER_MIN_WIDTH)
    );
  }

  #overviewOptions(selected: string | undefined) {
    return {
      hyperlinks: this.#options.hyperlinks ?? getCapabilities().hyperlinks,
      paint: this.#options.paint ?? PLAIN,
      selected,
      banner: this.#showBanner(),
    };
  }

  /** Keeps the selection on a selectable row; a member that left or became unselectable hands it on. */
  #layout() {
    const snapshot = this.#snapshot();
    const layout = layoutOverview(snapshot, this.#overviewOptions(this.#selected));
    const names = selectableNames(layout, snapshot.members);
    if (this.#selected === undefined || !names.includes(this.#selected)) {
      this.#selected = names[0];
      return {
        layout: layoutOverview(snapshot, this.#overviewOptions(this.#selected)),
        names,
      };
    }
    return { layout, names };
  }

  /** The body height and the furthest scroll for a body of `length` lines. */
  #geometry(length: number): { rows: number | undefined; viewport: number; maxScroll: number } {
    const rows = this.#options.tui.terminal?.rows;
    const room = rows === undefined ? length : Math.max(0, rows - 1);
    const scrollable = length > room;
    const viewport = Math.min(length, scrollable ? Math.max(0, room - 1) : room);
    return { rows, viewport, maxScroll: Math.max(0, length - viewport) };
  }

  render(width: number): readonly string[] {
    if (this.#options.compact) {
      return renderWidget(this.#snapshot()).map((line) => clip(line, width));
    }
    this.#width = width;
    if (this.#view !== undefined) return this.#view.render(width);
    const paint = this.#options.paint ?? PLAIN;
    const body = this.#layout().layout.lines;
    const footer = [paint.fg("dim", KEYBAR)];
    const { rows, viewport, maxScroll } = this.#geometry(body.length);
    const scrollable = body.length > (rows === undefined ? body.length : Math.max(0, rows - 1));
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

  #select(delta: number): void {
    const { layout, names } = this.#layout();
    if (names.length === 0) return;
    const at = this.#selected === undefined ? 0 : names.indexOf(this.#selected);
    const next = names[Math.min(Math.max(0, at + delta), names.length - 1)];
    this.#selected = next;
    const line = layout.rows.find((row) => row.name === next)?.line;
    if (line !== undefined) {
      const { viewport } = this.#geometry(layout.lines.length);
      if (line < this.#scroll) this.#scroll = line;
      else if (line >= this.#scroll + viewport) this.#scroll = line - viewport + 1;
    }
    this.#options.tui.requestRender();
  }

  #open(): void {
    this.#layout();
    if (this.#selected === undefined) return;
    this.#view = new TranscriptView({
      name: this.#selected,
      source: this.#source,
      tui: this.#options.tui as TUI,
      paint: this.#options.paint ?? PLAIN,
      keybindings: this.#options.keybindings ?? NO_KEYS,
      settings: this.#options.settings ?? transcriptSettings({}),
      fill: this.#options.fill,
    });
    this.#options.tui.requestRender();
  }

  #closeView(): void {
    this.#view?.dispose();
    this.#view = undefined;
    this.#options.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.#view !== undefined) {
      if (matchesKey(data, "escape")) this.#closeView();
      else this.#view.handleInput(data);
      return;
    }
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
    if (matchesKey(data, "up")) {
      this.#select(-1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.#select(1);
      return;
    }
    if (matchesKey(data, "enter")) {
      this.#open();
      return;
    }
    if (matchesKey(data, "escape")) {
      this.#options.done?.(undefined);
    }
  }

  /**
   * Wheel scrolling for the overlay, which Pi delivers only in its fullscreen mode with mouse
   * capture. The compact widget declines it so the wheel keeps scrolling Pi's own transcript.
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.#options.compact) return undefined;
    if (this.#view !== undefined) return this.#view.handleMouse(event);
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    const { maxScroll } = this.#geometry(this.#layout().layout.lines.length);
    this.#scroll = Math.min(Math.max(0, this.#scroll + event.wheelDelta), maxScroll);
    this.#options.tui.requestRender();
    return { handled: true };
  }

  invalidate(): void {}

  dispose(): void {
    this.#disposed = true;
    this.#view?.dispose();
    this.#view = undefined;
    this.#unwatch?.();
    this.#unwatch = undefined;
  }
}
