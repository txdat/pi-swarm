import { stat } from "node:fs/promises";
import { type Component, getCapabilities, matchesKey, type TUI } from "@earendil-works/pi-tui";
import {
  readTranscript,
  renderOverview,
  renderWidget,
  type SwarmPanelSource,
  type SwarmSnapshot,
} from "./overview.ts";
import { type PlanView, readPlan } from "./plan.ts";

export interface SwarmPanelOptions {
  /** The compact widget draws one summary line; the overlay draws the full overview. */
  compact: boolean;
  tui: Pick<TUI, "requestRender">;
  done?: (result: undefined) => void;
  onStatus?: (text: string) => void;
  hyperlinks?: boolean;
  intervalMs?: number;
}

/**
 * The live view behind both the compact widget and the `/swarm` overlay: it reads the plan file
 * and the selected member's transcript on a fixed interval, then asks the host TUI to redraw.
 * Worker posts happen in other sessions, so a timer is the one refresh source that sees them.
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
  #disposed = false;

  constructor(source: SwarmPanelSource, options: SwarmPanelOptions) {
    this.#source = source;
    this.#options = options;
    const members = source.members();
    this.#selected =
      members.find((member) => member.role !== "coordinator")?.name ?? members[0]?.name ?? null;
    const timer = setInterval(() => this.#tick(), options.intervalMs ?? 1000);
    timer.unref?.();
    this.#timer = timer;
  }

  #tick(): void {
    if (this.#disposed) return;
    void this.refresh().then(() => {
      if (!this.#disposed) this.#options.tui.requestRender();
    });
  }

  async refresh(): Promise<void> {
    if (this.#disposed) return;
    const selected = this.#selected;
    const plan = await readPlan(this.#source.planFile);
    if (this.#disposed) return;
    const posts = this.#source.posts(20);
    await this.#refreshTranscript(selected);
    if (this.#disposed) return;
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

  render(_width: number): readonly string[] {
    const snapshot = this.#snapshot();
    if (this.#options.compact) return renderWidget(snapshot);
    return renderOverview(snapshot, {
      hyperlinks: this.#options.hyperlinks ?? getCapabilities().hyperlinks,
    });
  }

  selectMember(name: string): void {
    if (!this.#source.members().some((member) => member.name === name)) return;
    this.#selected = name;
    this.#transcript = [];
    this.#transcriptFor = null;
    this.#transcriptKey = undefined;
    this.#tick();
  }

  handleInput(data: string): void {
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

  /** There is no cached rendering to drop: `render` reads the snapshot on every draw. */
  invalidate(): void {}

  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
  }
}
