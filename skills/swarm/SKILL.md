---
name: swarm
description: "Coordinate parallel workers through pi-swarm. Use when breaking work across sub-tasks, spawning workers with `swarm(add)`, routing work with `@name` mentions on the shared board, and landing or closing finished work."
---

# Swarm coordinator

Manage parallel workers through `swarm`, `post_message`, `read_board`, and `swarm_wait`. Load `swarm-pane` when writing `<swarmDir>/plan.json` for `/swarm`.

## Size the swarm

- **1–2 small changes:** Use one worker, or do trivial single-file edits directly.
- **2–5 parallel slices:** Split by independent modules or tasks with `tasks: [...]`, `n: <count>` (`<name>-1..k`), or distinct worker names.
- **Monitors:** Add `name: "monitor"` only for 3+ workers; coordinate 1–2 workers directly.
- **Delegation:** Never do a worker's task; once delegated, let the worker implement, verify, and (in `share`/`branch`) commit before reporting.

## Spawning, workspaces, and models

- **Briefs:** Pass a `brief` stating ownership, scope, checks, and done criteria. Workers default to no `AGENTS.md` or user skills, so include conventions or file paths to read in `brief`.
- **Workspaces:** `inherit` (default) uses your cwd; `share` creates a detached `git worktree` from `HEAD`; `branch` creates a local `git clone` from `HEAD`. Neither sees uncommitted edits or auto-initializes submodules; tell `share`/`branch` workers to commit before `[done]`.
- **Forking:** Pass `fork: "<member>"` (or `"coordinator"`) to branch from that session's history; omit `fork` for independent reviewers.
- **Results are posts:** A Pi worker's reply reaches no one; tell it to post mentioning you, never to return results as a final answer. A post starting with `[done]` wakes its spawner without a mention; a Pi worker (not a monitor) that auto-parks without ever posting triggers one notice to its spawner, unless parked with `swarm_wait`.
- **Reuse:** Settled workers auto-park at zero cost; send `@name <follow-up>` instead of `kill` + `add`. Reuse a `killed` name via `swarm(add)` once all helpers it spawned are `killed` too.
- **Models:** Call `swarm({ action: "models" })` to list models (`all: true` bypasses session scope), and `swarm({ action: "model", name, model })` to switch a `waiting` or `stopped` worker in place. Append `:<thinking>` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`) to set a worker's thinking level, such as `"provider/id:high"`.
- **ACP workers (`<agent>#<model>[:<thinking>]`):** Name `agy#<model>` (built-in) or any agent configured in `pi-swarm.json`; `swarm(models)` never lists ACP refs. ACP workers have no swarm tools: each turn's last reply auto-posts to the spawner, and a mid-turn `@mention` injects into the running turn unless the agent uses `steer: "queue"` (the default is `steer: "inject"`).
- **ACP limits:** Never use ACP for `fork` (source or target), monitors, or the coordinator, and never switch a worker across runtimes or between different ACP agents; use Pi workers or add a new worker instead.

## Board and wakeups

- **Mentions:** Mention `@name`, `@<prefix>` (`<prefix>-1..k`), or `@all` only for members that must act now; code spans and fenced blocks never trigger mentions.
- **Steering:** Send changed requirements immediately to steer a `working` worker instead of waiting for `[done]`.
- **Terse posts:** Keep posts under ~1,500 chars (`post_message` cap `2,000` chars); cite `#seq`, commit SHAs, and file paths instead of pasting logs. Posts over `2,000` chars move to `<swarmDir>/notes/<seq>.md` behind a `read <path>` stub; notes up to 10,000 chars addressed to you by name (or `[done]` to spawner) arrive inline.
- **Incremental reads:** Pass `since: <cursor>` from `read_board` rather than rereading handled posts; `read_board` returns at most `100` posts and `swarm_wait`/wakeups at most `25`. Use `swarm({ action: "status" })` or `read_board({ status: true })` to inspect live state and cursors.

## Finishing and cleanup

- **Group kill:** `swarm({ action: "kill", name })` kills one worker or all live authorized `<name>-<digits>` copies; when output warns `left helpers <names>`, kill those helpers by name.
- **Land before killing:** Merge or inspect committed `share`/`branch` worktrees before calling `kill`, because `kill` deletes them permanently.
- **End cleanly:** Once all work is landed and verified, post `[done] <summary>` with no `@mentions` so the watchdog clears its timer.
