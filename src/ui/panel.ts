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
  FEED_POSTS,
  PREVIEW_LINES,
  readTranscript,
  readTranscriptRaw,
  renderOverview,
  renderStatus,
  renderTranscript,
  renderWidget,
  type SwarmPanelSource,
  type SwarmSnapshot,
  TRANSCRIPT_MESSAGES,
} from "./overview.ts";
import type { PlanView } from "./plan.ts";
import { type Paint, PLAIN } from "./style.ts";

export interface SwarmPanelOptions {
  /** The compact widget draws one summary line; the overlay draws the full overview. */
  compact: boolean;
  /**
   * The host TUI. `terminal` is optional so a test draw seeds only `requestRender`; without it the
   * overlay has no row budget and draws every line, as it does before the first terminal resize.
   */
  tui: Pick<TUI, "requestRender"> & { terminal?: Pick<Terminal, "rows"> };
  done?: (result: undefined) => void;
  /** The footer status line; `undefined` clears it, which an empty board does. */
  onStatus?: (text: string | undefined) => void;
  hyperlinks?: boolean;
  /** The host theme for the overlay's own lines; the compact widget stays one plain summary line. */
  paint?: Paint;
  intervalMs?: number;
  /** Draw exactly the terminal's rows, so a full-page overlay paints over the content behind it. */
  fill?: boolean;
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

/** The keys the overlay answers, drawn on the footer row while no notice or kill question owns it. */
const KEYBAR = "↑↓ select · enter transcript · k kill · r refresh · esc close";
/** The same row in the full transcript view, which has no selection or kill question of its own. */
const TRANSCRIPT_KEYBAR = "esc back · ↑↓ line · PgUp/PgDn page";

/** The overlay shows either the swarm overview or one member's whole transcript. */
type PanelMode = "overview" | "transcript";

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
  #mode: PanelMode = "overview";
  /** The full transcript view's messages; the preview block keeps its own, shorter tail. */
  #full: string[] = [];
  #fullFor: string | null = null;
  #fullKey: string | undefined;
  /** The transcript view follows the newest message until a scroll key takes over. */
  #follow = false;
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
    const posts = this.#source.posts(FEED_POSTS);
    if (!this.#options.compact) {
      if (this.#mode === "transcript") await this.#refreshFull(selected);
      else await this.#refreshTranscript(selected);
      if (this.#disposed) return;
    }
    this.#plan = plan;
    this.#posts = posts;
    this.#options.onStatus?.(renderStatus(this.#snapshot()));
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
    this.#transcript = key === "missing" ? [] : await readTranscript(file, PREVIEW_LINES);
    this.#transcriptFor = selected;
    this.#transcriptKey = key;
  }

  /** The same `stat` gate, reading the longer tail the full transcript view draws. */
  async #refreshFull(selected: string | null): Promise<void> {
    const file = selected === null ? undefined : this.#source.transcriptFile(selected);
    if (file === undefined) {
      this.#full = [];
      this.#fullFor = selected;
      this.#fullKey = undefined;
      return;
    }
    let key: string;
    try {
      const info = await stat(file);
      key = `${info.mtimeMs}:${info.size}`;
    } catch {
      key = "missing";
    }
    if (this.#fullFor === selected && this.#fullKey === key) return;
    this.#full = key === "missing" ? [] : await readTranscriptRaw(file, TRANSCRIPT_MESSAGES);
    this.#fullFor = selected;
    this.#fullKey = key;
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
    const paint = this.#options.paint ?? PLAIN;
    const body =
      this.#mode === "transcript"
        ? renderTranscript(
            this.#selected,
            this.#fullFor === this.#selected ? this.#full : undefined,
            paint,
          )
        : renderOverview(snapshot, {
            hyperlinks: this.#options.hyperlinks ?? getCapabilities().hyperlinks,
            paint,
          });
    const footer: string[] = [];
    if (this.#pendingKill !== null) {
      footer.push(
        paint.fg(
          "warning",
          `Kill ${this.#pendingKill}? press y to confirm, any other key to cancel`,
        ),
      );
    }
    if (this.#notice !== null) footer.push(this.#notice);
    // The keybar yields the row to a question or a notice, so the footer stays one line tall.
    if (footer.length === 0) {
      footer.push(paint.fg("dim", this.#mode === "transcript" ? TRANSCRIPT_KEYBAR : KEYBAR));
    }
    const rows = this.#options.tui.terminal?.rows;
    // The body gets the rows the footer leaves, and one of them goes to the indicator once the
    // body scrolls; that keeps body, indicator, and footer at or under the terminal's height even
    // when a tiny window has no row left for a line to scroll.
    const room = rows === undefined ? body.length : Math.max(0, rows - footer.length);
    const scrollable = body.length > room;
    const viewport = Math.min(body.length, scrollable ? Math.max(0, room - 1) : room);
    const maxScroll = Math.max(0, body.length - viewport);
    // A transcript opens on its newest message and stays there until a scroll key moves it.
    this.#scroll = this.#follow ? maxScroll : Math.min(Math.max(0, this.#scroll), maxScroll);
    const start = this.#scroll;
    const end = Math.min(body.length, start + viewport);
    const lines = body.slice(start, end);
    if (scrollable && viewport > 0) {
      lines.push(paint.fg("dim", `lines ${start + 1}-${end} of ${body.length} · PgUp/PgDn`));
    }
    lines.push(...footer);
    const clipped = lines.map((line) => clip(line, width));
    // A full-page overlay covers the screen only if it draws every row: the rows it leaves out show
    // the transcript behind it, so the panel fills the rest with blank lines of its own.
    if (this.#options.fill === true && rows !== undefined) {
      while (clipped.length < rows) clipped.push("");
    }
    return clipped;
  }

  selectMember(name: string): void {
    if (!this.#source.members().some((member) => member.name === name)) return;
    this.#selected = name;
    this.#mode = "overview";
    this.#follow = false;
    this.#scroll = 0;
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
    if (this.#mode === "transcript") {
      if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
        this.#mode = "overview";
        this.#follow = false;
        this.#scroll = 0;
        this.#schedule();
        return;
      }
      if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
        this.#page(matchesKey(data, "pageUp") ? -1 : 1);
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        this.#scrollBy(matchesKey(data, "up") ? -1 : 1);
        return;
      }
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
    if (matchesKey(data, "enter")) {
      this.#openTranscript();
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

  /** Move the viewport one page; `render` clamps the result to the body's own length. */
  #page(direction: -1 | 1): void {
    const rows = this.#options.tui.terminal?.rows;
    const size = rows === undefined ? PAGE_FALLBACK : Math.max(1, rows - 1);
    this.#scrollBy(direction * size);
  }

  /** Move the viewport by lines; a scroll key stops the transcript from chasing new messages. */
  #scrollBy(delta: number): void {
    this.#follow = false;
    this.#scroll = Math.max(0, this.#scroll + delta);
    this.#options.tui.requestRender();
  }

  /**
   * Open the selected member's whole transcript. A member with no persisted session has nothing to
   * draw, so the overlay says so instead of showing an empty page it cannot fill.
   */
  #openTranscript(): void {
    const member = this.#selected;
    if (member === null || this.#source.transcriptFile(member) === undefined) {
      this.#notice = member === null ? "no member to show" : `no transcript for ${member}`;
      this.#options.tui.requestRender();
      return;
    }
    this.#mode = "transcript";
    this.#notice = null;
    this.#scroll = 0;
    this.#follow = true;
    this.#schedule();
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
