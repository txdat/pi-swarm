---
name: swarm-pane
description: "Write <swarmDir>/plan.json for the pi-swarm overview and use Screenshot: lines on the board. Use when coordinating a pi-swarm, so the /swarm overlay groups the roster by outcome."
---

# Swarm pane

The `/swarm` overlay and the compact widget read `<swarmDir>/plan.json` and the shared board. Write the plan file after you decide the work, and keep it current as threads finish.

`<swarmDir>` is the swarm directory the extension prints or the session state lives in: `<agentDir>/swarm/<sessionId>/`. Do not edit `roster.json` or `board.jsonl`; the extension owns them.

## `plan.json`

Write this once the workers are added, and rewrite it when you add workers, move work, or change the goal. It is `agy`'s `swarm_pane` document:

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
| `goal.title` | string | The swarm's goal, 4 to 8 words, printed after `Goal:`. |
| `goal.line` | string | At most 12 words, printed after the title on the same line. |
| `tasks` | object | One summary per worker name: that worker's piece in a few words. |
| `threads` | array | One entry per group of work the swarm delivers, 1 to 6, never one per agent. |
| `threads[].id` | string | The entry's stable name. |
| `threads[].title` | string | The short heading the overlay prints. |
| `threads[].goal` | string | What the group delivers; printed after its title. |
| `threads[].tasks` | array | The worker names the group covers. |

The overlay prints one header line, `Swarm: <title> · <n> working · <n> waiting · #<seq>`, then the goal on one line as `Goal: <goal.title> — <goal.line>` (just `Goal: <goal.title>` when `goal.line` is empty). Each entry in `threads` gets one `Outcome: <threads[].title> — <threads[].goal>` heading, in the file's order.

A worker appears under the `threads` entry whose `tasks` list names it, and every other member appears under `Unassigned`. A member is one row: a `▸` cursor on the selected one, its state mark (`▶️` working, `⏸️` waiting, `🛑` stopped, `❌` killed, `⚪` spawning), its name, the model it runs on, its state, and the summary from `tasks` when the file has one. A member with no recorded model shows `-`, and a ref longer than the column is elided in its middle (`head…tail`), so two models that differ only in their version, date, or variant suffix still read as different rows. The row carries no role, so `swarm(status)` stays the place to read that. A name the roster does not hold is ignored.

Below the roster the overlay prints the last six board posts, one line each (`#<seq> <member>: <text>`), keeping up to two `Screenshot:` lines of a post as their own indented lines. Then comes a three-line `Preview: <member>` of the selected worker's transcript. A swarm with no posts or no transcript simply omits those blocks.

Extra fields are ignored; an entry without `id` and a non-empty `goal` is skipped, and a missing `title` falls back to its `id`.

If `plan.json` is missing, unreadable, or malformed JSON, or its `goal`, `tasks`, or `threads` has the wrong type, the overlay falls back to a flat roster listing every member with its name, model, and state. An absent key defaults instead: no goal line, an empty `tasks` object, or no entries. A `goal` object without a title states no goal. A plan written in the previous `goal` string + `tasks` array form is malformed and draws the flat roster, so rewrite it in this form. Fix the file and reopen `/swarm`; the overview refreshes itself while open, so a rewritten plan appears without restarting Pi.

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
