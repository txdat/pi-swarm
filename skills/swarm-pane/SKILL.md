---
name: swarm-pane
description: "Write <swarmDir>/plan.json for the pi-swarm overview and use Screenshot: lines on the board. Use when coordinating a pi-swarm, so the /swarm overlay groups the roster by outcome."
---

# Swarm pane

Write `<swarmDir>/plan.json` after adding workers, and update it when workers or outcomes change. `<swarmDir>` is `<agentDir>/swarm/<sessionId>/`; never edit `roster.json` or `board.jsonl`, because the extension owns them.

## `plan.json`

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
| `goal.title` | string | Swarm goal (4–8 words). |
| `goal.line` | string | Short subtitle (<= 12 words). |
| `tasks` | object | One short summary per worker name. |
| `threads` | array | 1–6 outcome groups (`id`, `title`, `goal`, `tasks`). Each lists its workers where its `tasks` list names it. |
| `threads[].id` | string | Stable outcome identifier. |
| `threads[].title` | string | Short outcome heading. |
| `threads[].goal` | string | One-line outcome summary. |
| `threads[].tasks` | array | Worker names assigned to this outcome. |

When `plan.json` is missing, malformed, or written in the previous `goal` string + `tasks` array form, the overlay falls back to a flat roster.

## Overlay

In `/swarm`, users navigate workers with `↑↓`, open a read-only transcript with `enter` (live or from file; never prompts, aborts, or mutates), toggle tool rows with `app.tools.expand`, and press `esc` to go back or close.

## `Screenshot:` lines

Put each screenshot on its own line in `post_message`:

```text
Screenshot: <path> | <caption>
```

- `<path>` may be absolute or relative to the coordinator's cwd.
- `<caption>` is optional; keep `|` only when adding a caption.
