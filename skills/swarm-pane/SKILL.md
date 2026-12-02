---
name: swarm-pane
description: "Write <swarmDir>/plan.json for the pi-swarm overview and use Screenshot: lines on the board. Use when coordinating a pi-swarm, so the /swarm overlay groups the roster by outcome."
---

# Swarm pane

The `/swarm` overlay and the compact widget read `<swarmDir>/plan.json` and the shared board. Write the plan file after you decide the work, and keep it current as threads finish.

`<swarmDir>` is the swarm directory the extension prints or the session state lives in: `<agentDir>/swarm/<sessionId>/`. Do not edit `roster.json` or `board.jsonl`; the extension owns them.

## `plan.json`

```json
{
  "goal": "Ship the parser and its docs",
  "threads": [
    { "id": "t1", "title": "Parser", "outcome": "Parser ships" },
    { "id": "t2", "title": "Docs", "outcome": "Docs ship" }
  ],
  "tasks": [
    { "id": "a", "title": "Implement the grammar", "thread": "t1", "assignee": "parser" },
    { "id": "b", "title": "Write the guide", "thread": "t2", "assignee": "writer" }
  ]
}
```

| Field | Type | Meaning |
|---|---|---|
| `goal` | string | The swarm's goal, shown under the title. |
| `threads` | array | One entry per outcome: `id`, `title`, and the `outcome` heading the overlay shows. |
| `tasks` | array | One entry per task: `id`, `title`, the `thread` id it belongs to, and the `assignee` member name. |

The overlay renders one `Outcome:` heading per thread, in `threads` order, and lists under it the roster members named by that thread's `tasks[].assignee`. A member with no assigned task appears under `Unassigned`. Extra fields are ignored; entries missing `id`, `outcome`, `thread`, or `assignee` are skipped.

If `plan.json` is missing, unreadable, or malformed JSON, the overlay falls back to a flat roster table of every member with its role and state. Fix the file and reopen `/swarm`; the overview refreshes itself while open, so a rewritten plan appears without restarting Pi.

## `Screenshot:` lines

Put a screenshot on the board as its own line in a post:

```text
Screenshot: <path> | <caption>
```

- `<path>` is absolute, or relative to the coordinator's working directory.
- `<caption>` is optional; keep the `|` separator.
- The overlay renders the line as a clickable file path when the terminal supports OSC 8 hyperlinks, and as `<path> — <caption>` otherwise.
- A line whose path is empty is left as written.

Example post:

```text
The parser handles nested groups now.
Screenshot: /tmp/swarm-parser.png | nested groups after the fix
```

## Coordinate through the board

- `post_message` one focused status line per milestone; mention a worker as `@name` when it is the one that must act.
- `read_board` before you summarize, so the overlay and your report agree.
- `swarm_wait` to park until the next `@mention` instead of polling.
