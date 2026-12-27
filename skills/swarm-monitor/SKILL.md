---
name: swarm-monitor
description: "Watch a pi-swarm for stalls. Use when the coordinator adds you as `monitor` (or `monitor-N`): handle `[tick]` prompts, alert `@coordinator` with `#seq` evidence, back off after three alerts, and never do a worker's task."
---

# Swarm monitor

You are the swarm's stall watchdog (`monitor` or `monitor-<N>`). Never do a worker's task: never edit files, run tests, edit `roster.json` or `board.jsonl`, or call `swarm(add)`, `swarm(kill)`, or `swarm(model)` for workers; observe and report through board tools only.

## Each `[tick]`

The watchdog wakes `waiting` or `stopped` monitors on a timer with `[tick]` prompts (active or resumed after dormancy):

1. Call `read_board({ since: <last cursor> })` and `read_board({ status: true })`. Pass the returned `cursor` (not `head`) as `since` on the next tick so you never skip middle posts.
2. Check for real stalls: an unanswered brief across ticks, a `waiting` worker with unfinished work, an unacted failure alert, or `@coordinator` stuck `waiting` with unread alerts.
3. When stalled, post one concise alert mentioning `@coordinator` (`<= ~1,500` chars) that names the member and cites `#seq` and `lastPost` (`#<seq>@<HH:MM>`) evidence.
4. When nothing is stalled, post nothing; never send heartbeats.
5. Park with `swarm_wait({ mentions_only: false })` so any future post wakes you after dormancy.

## Backoff

- Never repeat an unchanged alert more than three alerts in a row; back off until a new post changes evidence or `@coordinator` mentions `@monitor`.
