import { stat } from "node:fs/promises";
import {
  type Component,
  getCapabilities,
  matchesKey,
  type Terminal,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import {
  readTranscript,
  renderOverview,
  renderWidget,
  type SwarmPanelSource,
  type SwarmSnapshot,
} from "./overview.ts";
import type { PlanView } from "./plan.ts";

export interface SwarmPanelOptions {
  /** The compact widget draws one summary line; the overlay draws the full overview. */
  compact: boolean;
  /**
   * The host TUI. `terminal` is optional so a test draw seeds only `requestRender`; without it the
   * overlay has no row budget and draws every line, as it does before the first terminal resize.
   */
  tui: Pick<TUI, "requestRender"> & { terminal?: Pick<Terminal, "rows"> };
  done?: (result: undefined) => void;
  onStatus?: (text: string) => void;
  hyperlinks?: boolean;
  intervalMs?: number;
  /** Kill one member and answer with the notice the overlay shows; the overlay's `k` action. */
  onKill?: (name: string) => Promise<string>;
}

const detail = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Clip one drawn line to the viewport width. `truncateToWidth` measures grapheme cells and keeps
 * ANSI and OSC 8 sequences balanced, so a clipped `Screenshot:` hyperlink still closes its link.
 */
const clip = (line: string, width: number): string =>
  width > 0 ? truncateToWidth(line, width) : line;

/** The keys one page moves; a row is reserved for the scroll indicator line. */
const PAGE_FALLBACK = 10;

/**
 * The live view behind both the compact widget and the `/swarm` overlay: it reads the plan file
 * and the selected member's transcript on a fixed interval, then asks the host TUI to redraw.
 * The compact widget reads neither file, so its tick costs only the in-memory roster and board
 * reads; worker posts happen in other sessions, so the source's change signal and the timer are
 * the two refresh sources that see them.
 */
export class SwarmPanel implements Component {
  readonly #source: SwarmPanelSource;
  readonly #options: SwarmPanelOptions;
  readonly #timer: ReturnType<typeof setInterval> | undefined;
  #plan: PlanView | null = null;
  #posts: SwarmSnapshot["posts"] = [];
  #transcript: string[] = [];
  #transcriptFor: string | null = null;
  #transcriptKey: string | undefined;
  #selected: string | null;
  /** The first body line the overlay draws; the terminal's rows bound how many follow it. */
  #scroll = 0;
  #pendingKill: string | null = null;
  #notice: string | null = null;
  #unwatch: (() => void) | undefined;
  #refreshing = false;
  #again = false;
  #disposed = false;

  constructor(source: SwarmPanelSource, options: SwarmPanelOptions) {
    this.#source = source;
    this.#options = options;
    const members = source.members();
    this.#selected =
      members.find((member) => member.role !== "coordinator")?.name ?? members[0]?.name ?? null;
    this.#unwatch = source.watch?.(() => this.#schedule());
    const timer = setInterval(() => this.#schedule(), options.intervalMs ?? 1000);
    timer.unref?.();
    this.#timer = timer;
  }

  /**
   * One refresh at a time: a signal that arrives while a refresh runs marks one follow-up instead
   * of stacking a second read over the first, so a burst of roster writes costs one redraw.
   */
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

  async refresh(): Promise<void> {
    if (this.#disposed) return;
    const selected = this.#selected;
    // The compact widget draws neither the plan nor the transcript, so a tick must not read them.
    const plan = this.#options.compact ? null : await this.#source.plan();
    if (this.#disposed) return;
    const posts = this.#source.posts(20);
    if (!this.#options.compact) {
      await this.#refreshTranscript(selected);
      if (this.#disposed) return;
    }
    this.#plan = plan;
    this.#posts = posts;
    this.#options.onStatus?.(renderWidget(this.#snapshot())[0] ?? "");
  }

  /**
   * A tick costs one `stat`; the session file is parsed only when its size or mtime moved, so a
   * long worker's transcript is not re-read every second while its conversation is unchanged.
   */
  async #refreshTranscript(selected: string | null): Promise<void> {
    const file = selected === null ? undefined : this.#source.transcriptFile(selected);
    if (file === undefined) {
      this.#transcript = [];
      this.#transcriptFor = selected;
      this.#transcriptKey = undefined;
      return;
    }
    let key: string;
    try {
      const info = await stat(file);
      key = `${info.mtimeMs}:${info.size}`;
    } catch {
      key = "missing";
    }
    if (this.#transcriptFor === selected && this.#transcriptKey === key) return;
    this.#transcript = key === "missing" ? [] : await readTranscript(file);
    this.#transcriptFor = selected;
    this.#transcriptKey = key;
  }

  /** Renders reuse the tail the last refresh read, so a draw never rescans the board. */
  #snapshot(): SwarmSnapshot {
    const current = this.#transcriptFor === this.#selected;
    return {
      title: this.#source.title(),
      plan: this.#plan,
      members: this.#source.members(),
      posts: this.#posts,
      transcript: current ? this.#transcript : [],
      selected: this.#selected,
      baseDir: this.#source.baseDir,
    };
  }

  render(width: number): readonly string[] {
    const snapshot = this.#snapshot();
    if (this.#options.compact) return renderWidget(snapshot).map((line) => clip(line, width));
    const body = [
      ...renderOverview(snapshot, {
        hyperlinks: this.#options.hyperlinks ?? getCapabilities().hyperlinks,
      }),
    ];
    const footer: string[] = [];
    if (this.#pendingKill !== null) {
      footer.push(`Kill ${this.#pendingKill}? press y to confirm, any other key to cancel`);
    }
    if (this.#notice !== null) footer.push(this.#notice);
    const rows = this.#options.tui.terminal?.rows;
    // The body gets the rows the footer leaves, and one of them goes to the indicator once the
    // body scrolls; that keeps body, indicator, and footer at or under the terminal's height even
    // when a tiny window has no row left for a line to scroll.
    const room = rows === undefined ? body.length : Math.max(0, rows - footer.length);
    const scrollable = body.length > room;
    const viewport = Math.min(body.length, scrollable ? Math.max(0, room - 1) : room);
    this.#scroll = Math.min(Math.max(0, this.#scroll), Math.max(0, body.length - viewport));
    const start = this.#scroll;
    const end = Math.min(body.length, start + viewport);
    const lines = body.slice(start, end);
    if (scrollable && viewport > 0) {
      lines.push(`lines ${start + 1}-${end} of ${body.length} · PgUp/PgDn`);
    }
    lines.push(...footer);
    return lines.map((line) => clip(line, width));
  }

  selectMember(name: string): void {
    if (!this.#source.members().some((member) => member.name === name)) return;
    this.#selected = name;
    this.#transcript = [];
    this.#transcriptFor = null;
    this.#transcriptKey = undefined;
    this.#schedule();
  }

  handleInput(data: string): void {
    // A pending question owns the keyboard, so Escape cancels the kill instead of closing the
    // overlay: a user cannot dismiss the panel by reflex while a kill is armed.
    if (this.#pendingKill !== null) {
      const name = this.#pendingKill;
      this.#pendingKill = null;
      if (data === "y") {
        void this.#kill(name);
        return;
      }
      this.#notice = null;
      this.#options.tui.requestRender();
      return;
    }
    if (data === "k") {
      this.#armKill();
      return;
    }
    if (data === "r") {
      this.#notice = null;
      this.#schedule();
      return;
    }
    if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      this.#page(matchesKey(data, "pageUp") ? -1 : 1);
      return;
    }
    if (matchesKey(data, "escape")) {
      this.#options.done?.(undefined);
      return;
    }
    const all = this.#source.members();
    const workers = all.filter((member) => member.role !== "coordinator");
    const members = workers.length === 0 ? all : workers;
    if (members.length === 0) return;
    const current = Math.max(
      0,
      members.findIndex((member) => member.name === this.#selected),
    );
    const next = matchesKey(data, "up")
      ? Math.max(0, current - 1)
      : matchesKey(data, "down")
        ? Math.min(members.length - 1, current + 1)
        : current;
    const member = members[next];
    if (next !== current && member !== undefined) this.selectMember(member.name);
  }

  /** Move the viewport one page; `render` clamps the result to the feed's own length. */
  #page(direction: -1 | 1): void {
    const rows = this.#options.tui.terminal?.rows;
    const size = rows === undefined ? PAGE_FALLBACK : Math.max(1, rows - 1);
    this.#scroll = Math.max(0, this.#scroll + direction * size);
    this.#options.tui.requestRender();
  }

  /** Arm the confirmation for the selected member; a coordinator is never a kill target. */
  #armKill(): void {
    const member = this.#source.members().find((entry) => entry.name === this.#selected);
    if (member === undefined || member.role === "coordinator") {
      this.#notice = "no worker to kill";
      this.#options.tui.requestRender();
      return;
    }
    this.#pendingKill = member.name;
    this.#notice = null;
    this.#options.tui.requestRender();
  }

  async #kill(name: string): Promise<void> {
    const onKill = this.#options.onKill;
    if (onKill === undefined) {
      this.#notice = "kill is unavailable";
    } else {
      try {
        this.#notice = await onKill(name);
      } catch (error) {
        this.#notice = `kill failed: ${detail(error)}`;
      }
    }
    if (this.#disposed) return;
    this.#schedule();
  }

  /** There is no cached rendering to drop: `render` reads the snapshot on every draw. */
  invalidate(): void {}

  dispose(): void {
    this.#disposed = true;
    this.#unwatch?.();
    this.#unwatch = undefined;
    if (this.#timer !== undefined) clearInterval(this.#timer);
  }
}
