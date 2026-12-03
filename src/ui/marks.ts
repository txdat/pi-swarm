import type { RosterState } from "../runtime/roster.ts";
import type { Token } from "./style.ts";

/**
 * The triangle fzf displays on the current line: the user's `~/.zshrc` sets `--marker=▶`, reused as
 * the overlay's selection cursor so the swarm pane picks a row the way the shell's picker does. The
 * small solid triangle `▸` rather than fzf's `▶`, because the working mark `▶️` already owns the
 * full-size one; it is still one cell wide, so a member row keeps its columns.
 */
export const POINTER = "▸";

/**
 * One status mark per roster state, reusing the icon vocabulary `dev-stack` prints in
 * `dev-stack next --tree` (`plugins/dev/core/stack-view.ts`, `STATUS` and `MARK`), so a swarm
 * member reads the same way as a plan phase: `▶️` in progress, `⏸️` paused or waiting, `🛑` stopped,
 * `❌` blocked or dead, `⚪` not started yet.
 *
 * The pair `▶️`/`⏸️` is deliberately symmetric: working and waiting are the two live states a reader
 * watches in the overlay. The marks are copied rather than imported, because this package ships
 * without `dev-stack`, and every one is two cells wide, so a row keeps its columns lined up.
 */
export const STATE_MARK: Readonly<Record<RosterState, string>> = {
  spawning: "⚪",
  working: "▶️",
  waiting: "⏸️",
  stopped: "🛑",
  killed: "❌",
};

/** The theme token each mark is painted with; the mark's shape carries the state when color is off. */
export const STATE_TOKEN: Readonly<Record<RosterState, Token>> = {
  spawning: "muted",
  working: "accent",
  waiting: "muted",
  stopped: "dim",
  killed: "error",
};
