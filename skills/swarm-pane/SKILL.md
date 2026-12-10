---
name: swarm-pane
description: "Write <swarmDir>/plan.json for the pi-swarm overview and use Screenshot: lines on the board. Use when coordinating a pi-swarm, so the /swarm overlay groups the roster by outcome."
---

# Swarm pane

The `/swarm` overlay and the compact widget read `<swarmDir>/plan.json` and the shared board. Write `<swarmDir>/plan.json` after you decide the work, and keep it current as threads finish.

`<swarmDir>` is `<agentDir>/swarm/<sessionId>/`. Never edit `roster.json` or `board.jsonl`; the extension owns them.

## `plan.json`

Write this once workers are added, and update it if workers or goals change:

```json
{
  "goal": {
    "title": "Ship the parser and its docs",
    "line": "Grammar first, then the guide."
  },
  "tasks": {
    "parser": "Implement the grammar",
    "writer": "Write the guide"
  },
  "threads": [
    {
      "id": "t1",
      "title": "Parser",
      "goal": "Nested groups parse.",
      "tasks": ["parser"]
    },
    {
      "id": "t2",
      "title": "Docs",
      "goal": "The guide covers the grammar.",
      "tasks": ["writer"]
    }
  ]
}
```

| Field | Type | Meaning |
|---|---|---|
| `goal.title` | string | Swarm goal (4–8 words), printed after `Goal:`. |
| `goal.line` | string | Short subtitle (<= 12 words), printed on the same line. |
| `tasks` | object | One short summary per worker name. |
| `threads` | array | 1–6 outcome groups (`id`, `title`, `goal`, `tasks`). Each outcome lists its assigned workers where its `tasks` list names it. |
| `threads[].id` | string | Stable identifier (`id`). |
| `threads[].title` | string | Short outcome heading (`title`). |
| `threads[].goal` | string | Outcome summary (`goal`) shown after its title. |
| `threads[].tasks` | array | Worker names belonging to this outcome (`tasks`). |

The overlay renders one header line (`Swarm: <title> · <n> working · <n> waiting · #<seq>`), `Goal: <goal.title> — <goal.line>`, and each `Outcome: <threads[].title> — <threads[].goal>` group with member rows (`state mark`, `name`, elided `model`, `state`, and `tasks` summary), plus `Unassigned` for remaining members (use `swarm(status)` / `read_board({ status: true })` for full workspace paths and cursors). Below the roster, it prints the last six board posts (`#<seq> <member>: <text>`) and up to two `Screenshot:` lines per post.

If `plan.json` is missing or malformed, or written in the previous `goal` string + `tasks` array form is malformed, the overlay falls back to a flat roster. Press `r` inside `/swarm` to force a fresh read of `plan.json`.

## Reading a worker's transcript

`↑↓` (up and down) move a highlighted `▸` row through the workers in the order the overview draws them (the coordinator and a worker that is still spawning are skipped); `PgUp`/`PgDn` still scroll the page without moving it. Press `enter` on a worker to read its whole conversation, drawn the way Pi's main chat draws it: your briefs and wakes with a `brief`/`wake`/`model switch`/`monitor tick` label, replies, and every tool call with its result. It streams live while the worker runs and shows the saved session file once the worker is stopped or killed (the header ends `live` or `from file`).

In a transcript, `↑`/`↓` scroll a line and `PgUp`/`PgDn` a page (the mouse wheel also scrolls the overview and the transcript in Pi's default fullscreen mode); the view follows new output until you scroll up. The key bound to `app.tools.expand` (shown in the keybar, `ctrl+o` by default) expands or collapses every tool row. `esc` goes back to the overview and a second `esc` closes the overlay. The view is read-only: it never prompts, aborts, or changes a worker, and it shows the last 200 messages.

## `Screenshot:` lines

Put a screenshot on its own line in a `post_message` call:

```text
Screenshot: <path> | <caption>
```

- `<path>` may be absolute or relative to the coordinator's working directory.
- `<caption>` is optional; keep the `|` separator if adding one.
- Rendered as a clickable OSC 8 hyperlink when supported, otherwise `<path> — <caption>`.
