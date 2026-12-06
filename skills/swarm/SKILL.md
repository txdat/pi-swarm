---
name: swarm
description: "Coordinate parallel workers through pi-swarm. Use when breaking work across sub-tasks, spawning workers with `swarm(add)`, routing work with `@name` mentions on the shared board, and landing or closing finished work."
---

# Swarm coordinator

Manage parallel workers through `swarm`, `post_message`, `read_board`, and `swarm_wait`. Load `swarm-pane` as well when writing `<swarmDir>/plan.json` for `/swarm`.

## Size the swarm cleanly

- **1–2 small changes:** consider one worker or do trivial single-file edits directly.
- **2–5 parallel slices:** split work by independent modules, packages, or tasks (`tasks: [...]` or `n: <count>` for `<name>-1..k`, or distinct worker names).
- **Monitors:** add a `monitor` worker (`name: "monitor"`) only when coordinating **3+ workers**; for 1–2 workers, coordinate directly without monitor overhead.
- **Do not do a worker's task:** once you delegate a slice, let the worker implement, verify, and (in `share`/`branch`) commit before reporting back.

## Spawning, workspaces, and reuse

- **`brief` is required on `swarm(add)`** — state what the worker owns, file/symbol scope, checks to run, and what done looks like. Note `brief` is posted to the board so every member sees `@<name> <brief>`.
- **Workspace mode:**
  - `inherit` (default): coordinator's own cwd, suited for read-only reviewers or non-overlapping work.
  - `share`: isolated `git worktree` (must be in a git repo with a valid commit). Tell workers to commit before reporting `[done]`.
  - `branch`: isolated `git clone --local` for independent branch work; commit before `[done]`.
- **`fork`:** pass `fork: "<member>"` (or `"coordinator"`) to branch from that session's history instead of starting cold; omit `fork` for independent reviewers.
- **Reuse warm workers:** a settled worker auto-parks (`mentions_only: true`) with zero idle cost. Send `@name <follow-up>` via `post_message` instead of `kill` + `add`.
- **Switch models dynamically:** `swarm({ action: "models" })` lists available models (`all: true` bypasses session scope). `swarm({ action: "model", name, model })` switches a `waiting` or `stopped` worker while keeping its conversation (`model` defaults to yours; `name` defaults to caller).

## Board & wakeup discipline

- **Doorbells, never CC:** `@name`, `@<prefix>` (wakes `<prefix>-1..k`), and `@all` wake sleeping or running targets cleanly. Mention only members that need to act now; backticks/fenced code blocks never trigger `@mentions`.
- **Keep posts terse (`<= ~1,500` chars):** summarize findings/status and cite `#seq`, commit SHAs, and file/log paths instead of pasting large logs or diffs.
- **Read incrementally:** pass `since: <last seq>` to `read_board` rather than rereading handled posts.
- **Inspect state:** `swarm({ action: "status" })` and `read_board({ status: true })` share one compact table showing live states (`spawning`, `working`, `waiting`, `stopped`), workspace mode/path, park cursor, and `readSeq`. `killed` workers are omitted and summarized via `killed: N`.

## Finishing and cleanup

- **Group kill:** `swarm({ action: "kill", name })` kills one worker or all live authorized `<name>-<digits>` copies.
- **Land before killing:** for `share`/`branch` workers, merge/cherry-pick/inspect their committed worktrees **before** calling `kill`, because `kill` prunes the worktree/clone permanently (use `reload`/`new`/`resume` safely—worktrees survive everything except `kill` and `quit`).
- **End cleanly:** once all work is landed and verified, post `[done] <summary>` via `post_message` starting with `[done]` and **no `@mentions`** so the watchdog clears its timer cleanly.
