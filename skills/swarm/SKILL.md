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

- **`brief` is required on `swarm(add)`** — state what the worker owns, file/symbol scope, checks to run, and what done looks like. Workers default to `workerSkills: "none"` and `workerContextFiles: "none"` (so they do not auto-load project `AGENTS.md` or user skills unless enabled in `pi-swarm.json`); put project conventions/rules directly in `brief` or point to the files to read. The worker receives the whole `brief`; board reads and wakes show other members its first `2,000` chars.
- **Workspace mode:**
  - `inherit` (default): coordinator's own cwd, suited for read-only reviewers or non-overlapping work.
  - `share`: isolated `git worktree` (must be in a git repo with a valid commit; submodules are not auto-initialized — run `git submodule update --init` if needed; only `HEAD` is visible, not uncommitted edits). Tell workers to commit before reporting `[done]`.
  - `branch`: isolated `git clone --local` for independent branch work (`origin` is copied from the parent's `origin` when set, or removed otherwise; submodules are not auto-initialized; only `HEAD` is visible, not uncommitted edits); commit before `[done]`.
- **`fork`:** pass `fork: "<member>"` (or `"coordinator"`) to branch from that session's history instead of starting cold; omit `fork` for independent reviewers.
- **Results are posts:** a worker's reply reaches no one; tell it to post its result mentioning you, never to "return it as its final answer". A worker post that starts with `[done]` wakes you even without the mention. A worker that auto-parks without ever posting makes the runtime post a one-time `worker "<name>" ended its turn without posting a result` notice to you; mention the worker to get the result.
- **Reuse warm workers or `killed` names:** a settled worker auto-parks (`mentions_only: true`) with zero idle cost — send `@name <follow-up>` via `post_message` instead of `kill` + `add`. Cleaned `killed` worker names can also be reused via `swarm(add)`, once every helper it spawned is `killed` too (a `stopped` one still blocks).
- **Switch models dynamically:** `swarm({ action: "models" })` lists available models (`all: true` bypasses session scope). `swarm({ action: "model", name, model })` switches a `waiting` or `stopped` worker while keeping its conversation (`model` defaults to yours; `name` defaults to caller). A `model` is either `provider/id` or a model id (vendor-qualified ids with `/` included; an id several providers offer needs `provider/id`), and appending `:<thinking>` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`) to any `model` in `add` or `model` sets that worker's thinking level, e.g. `"provider/id:high"`.
- **Run a worker on `agy` (`agy#`):** write a worker's `model` as `agy#<model>[:<thinking>]` to run it on the user's `agy` CLI over ACP instead of Pi; the prefix stays in `roster.json`. `swarm({ action: "models" })` never lists `agy#` references, with or without `all`, so name the `agy` model directly. An `agy#` worker has no Pi history or swarm tools: each turn's last reply text is posted automatically to its spawner (or the coordinator once that spawner is killed), unchanged and mentioning only that target, an empty turn posts `worker "<name>" ended its turn without a reply` there, and a failed turn is reported once. There is no fallback to Pi: a missing `agy` or failed open rejects `add`, and a failed revival leaves the worker `stopped` and tells its spawner why. Unsupported uses fail before changing anything: `fork` into an `agy#` model or from an `agy#` worker, switching a worker between Pi and `agy#` (live or stopped), an `agy#` coordinator, and `agy#` monitors. Switching a stopped `agy#` worker to another `agy#` model stores the reference unchecked.

## Board & wakeup discipline

- **Doorbells, never CC:** `@name`, `@<prefix>` (wakes `<prefix>-1..k`), and `@all` wake sleeping or running targets cleanly. Mention only members that need to act now; backticks/fenced code blocks never trigger `@mentions`.
- **Wait by ending your turn, never by polling:** `swarm_wait` returns at once and never blocks: posts, or `parked`, which ends your turn, so call it last and alone. To wait for workers, end your turn; you stay parked at zero cost and a new turn starts when a post mentions you (`swarm_wait({ mentions_only: false })` first to wake on any post). Never `sleep` in `bash` or loop `read_board`: wakes are held until your turn ends, so polling only adds delay and tokens. A `working` worker you mention gets a one-line notice after its current tool calls and reads the post then, so send changed requirements at once instead of waiting for its `[done]`.
- **Keep posts terse (`<= ~1,500` chars; `post_message` cap `2,000` chars):** a post over `2,000` chars is written whole to `<swarmDir>/notes/<seq>.md` and the board keeps only `@<names> read <path>` (or `(no addressee) read <path>`; spawn `brief`s are exempt), so summarize findings/status and cite `#seq`, commit SHAs, and file/log paths instead of pasting large logs or diffs. A note up to 10,000 chars addressed to you by name (or a `[done]` result to its spawner) arrives inline; open a `read <path>` stub only if it mentions you or your current task needs it.
- **Read incrementally:** pass `since: <cursor>` (returned by `read_board`) rather than rereading handled posts. `swarm_wait` resumes after your read cursor (an older `since` is raised to it) and never returns posts you already read; re-read on purpose with `read_board({ since })` or `read_board({ seqs })`. `swarm_wait` and wakeups carry at most the latest `25` matching posts and note any omitted older count; one `read_board` returns at most `100`.
- **Inspect state:** `swarm({ action: "status" })` and `read_board({ status: true })` share one compact table showing `state` (`spawning`, `working`, `waiting`, `stopped`), `from` lineage (`-` or `<spawner>(d<depth>)`), `model`, `workspace` (`mode:path`), `park`, `read` (`readSeq`), and `lastPost`. `killed` workers are omitted and summarized via `killed: N`.

## Finishing and cleanup

- **Group kill:** `swarm({ action: "kill", name })` kills one worker or all live authorized `<name>-<digits>` copies. A killed worker's helpers survive it: when the output warns `left helpers <names>`, kill them by name.
- **Land before killing:** for `share`/`branch` workers, merge/cherry-pick/inspect their committed worktrees **before** calling `kill`, because `kill` prunes the worktree/clone permanently (use `reload`/`new`/`resume` safely—worktrees survive everything except `kill` and `quit`).
- **End cleanly:** once all work is landed and verified, post `[done] <summary>` via `post_message` starting with `[done]` and **no `@mentions`** so the watchdog clears its timer cleanly.
