# AGENTS.md

`pi-swarm` is a standalone Pi package (`@earendil-works/pi-coding-agent` 1.10.0+) that adapts Antigravity's (`agy`) native swarm model to Pi with four design priorities: **thinnest footprint**, **highest `agy` parity**, **highest performance**, and **highest token saving and cache stability**.

## Architecture

The system design contract lives in [`docs/architecture/0_pi-swarm-extension.html`](docs/architecture/0_pi-swarm-extension.html). Read it before planning or implementing any contract:

- **`CT-1` (`src/board/`)**: `BoardStore` — flat append-only JSONL (`board.jsonl`, lazy append handle, group-committed `write` + `sync` with a failed batch truncated back off the file (later writes refused if that fails), torn-tail truncation + trailing-newline normalization on load), `post_message({ text })` (2,000-char cap; longer posts move whole to `notes/<seq>.md`, fsynced before the board append, behind a `@<mentions> read <path>` stub with mentions taken from the full text, delivered whole (`read_board`: unread posts only) to a member it names (not `@all`/`@<prefix>`) or as a `[done]` result to the spawner when ≤ 10,000 chars, within 20,000 chars per delivery (`expandForDelivery` copies sized by the stub's recorded `noteChars`, so only a note that will be delivered is read; stored posts stay stubs); spawn briefs exempt) returning compact `#seq`, `read_board({ since?, limit?, seqs?, status? })` (at most `MAX_READ_POSTS = 100` posts, bodies clamped on render) returning compact text (`head: N | cursor: M` + `#seq member: text` lines, or compact 2-space-separated 1-line-per-member status table with `from` lineage), `swarm_wait({ since?, mentions_only? })` (starts at `max(since, readSeq)`, so it never re-delivers read posts; capped at `MAX_WAIT_POSTS = 25` unread posts with omission hint, the cap every wake delivery also applies; own posts never wake), markdown/punctuation-tolerant `@name`/`@<prefix>` (numbered group)/`@all` addressing (code-stripped; a non-monitor worker's leading `[done]` post is also addressed to its spawner, or the coordinator once that spawner is killed), **single unified wake router** for both parked and `working` members (no duplicate `onPost` observer; a worker mentioned mid-turn is also steered one `[board]` notice pointing at `read_board`, while the post itself stays queued until read or settled), auto-park on `agent_settled` (eliminating mandatory trailing `swarm_wait` turns), strictly ascending `seq` enforced at load, O(log N + result) reads, and `memberTable` — the one status-row projection (40-row, 120-char-title caps; including `workspace`, `spawner`/`depth`, and real coordinator `working`/`waiting` state) shared by `read_board({ status: true })` and `swarm({ action: "status" })`.
- **`CT-2` (`src/runtime/`, `src/extension/session.ts`)**: `SwarmSession` & `WorkerRuntime` — in-process Pi SDK (`createAgentSession`), exact `agy` `swarm` actions (`add` with `n`/`tasks`/`fork`, `status`, `models`, `model` with optional `name` & `model`, `kill` including group prefix, `title` — no `role` or `channels`; any `model` may carry Pi's `provider/id:<thinking>` suffix, which sets that worker's thinking level), compact text tool outputs, zero per-turn `roster.json` writes (live turn/park state in memory; disk writes only on durable membership changes and `shutdown`, which persists `readSeq` + park state for workers and coordinator), cleaned `killed` name reuse, helper workspace inheritance from its spawner, `SPAWN_CONCURRENCY = 4` batch spawning with slot-reserved capacity checks and input-order briefs, kill-safe spawn and revival (no resurrection), helper authorization & survival across spawner kill (orphans reported; no name reuse until they are killed; inactive callers cannot mutate), lazy `ModelRuntime`, `ResourceLoaderCache` + pinned worker tools (`read`, resolved `bash`/`powershell`, `edit`, `write`, and the 4 swarm tools when `workerExtensions: "none"`), global `ModelRuntime` cache per `agentDir`, `globalThis`-anchored recursion guard, clean-leaf `SessionManager.forkFrom`, `stopped` worker revival (requires session file + workspace; only a worker marked as never having accepted its brief starts a fresh session, with the brief), and open-time `retryPendingCleanup`.
- **`CT-3` (`src/workspace/`)**: `WorkspaceManager` — `inherit` (no-op cleanup), `share` (`git worktree add --detach HEAD`), `branch` (`git clone --local`), unborn `HEAD` check, containment-checked (lexical and resolved) cleanup, records persisted before creation (after it when the target directory already existed), removal intent persisted before removal on `kill` and a failed removal persisted on `quit`, and the prune-before-delete rule on `quit`: `WorkspaceManager.cleanup` runs for every managed record whose workspace still exists before removing the session directory.
- **`CT-4` (`src/extension/`, `src/ui/`, `skills/`)**: `PiSwarmExtension` — `session_start`/`session_shutdown` durability, one owner per swarm directory (`owner.<pid>.json`) & bounded grace-deadline disposal (default 5 s across aborts and tracked handlers, ignoring cancelled `session_before_switch`), `quit`-only removal of this session's swarm directory (keeping board/roster across `reload`, `new`, `resume`, `fork`), ~150 ms coordinator wake coalescing (preserving `mentions_only: false` parks), `<agentDir>/pi-swarm.json` settings (`maxLiveWorkers`, `workerExtensions`, `workerSkills`, `workerContextFiles`, `workerThinkingLevel`, `shutdownTimeoutMs`, `watchdogIntervalMs`), `swarm` and board tools active from the start (a mid-session tool-list change drops the provider's cached prompt prefix), lean `/swarm` TUI widget (reactive `watch()`, 0 polling timers) & overlay (`plan.json` `threads` behind an `mtimeMs:size` cache, recent board feed, clickable `Screenshot:` paths, row selection with `Enter`/`Esc` navigation, mouse-wheel scrolling of the overview and transcript (fullscreen `tuiMode`), and a **view-only** worker transcript — Pi's own message components over the read-only `WorkerRuntime.transcript`/`observe` accessors while live, the saved session file once stopped or killed, last 200 messages, expand on `app.tools.expand`, subscribed only while open and never prompting, aborting, or writing — headless guard), name-based `monitor`/`monitor-N` 3-minute dormant/resume watchdog (`/^\[done\](?:\s|$)/` with no mentions), and bundled `skills/swarm/SKILL.md`, `skills/swarm-pane/SKILL.md`, and `skills/swarm-monitor/SKILL.md`.

## Stack & Toolchain Constraints

- **Runtime:** Node.js 24+ (ESM) and Pi 1.10.0+.
- **Build:** `src/` stays the source of truth and runs unbundled under Node 24 type-stripping (tests) — no bundler. `npm run build` runs `tsc -p tsconfig.build.json` to emit plain ESM JavaScript plus source maps into `dist/`, the artifact Pi and npm consumers load. `tsconfig.build.json` sets `rewriteRelativeImportExtensions`, so the `.ts` relative imports are emitted as `.js`.
- **Pi entry point:** `package.json` `pi.extensions` points at `./dist/extension/index.js`, so `dist/` must exist before `pi install .` / `pi -e .` for a local checkout; `prepare` (which also runs `npm run devtools`) builds it for `npm install`, `npm pack`, and git/npm installs. Never point `pi.extensions` back at `src/`.
- **Erasable TypeScript:** Use `import type` (`verbatimModuleSyntax`), `.ts` extensions in relative imports, and no `enum`, `namespace`, or constructor parameter properties.
- **Dependencies:**
  - `dependencies`: empty (Node built-ins only: `node:async_hooks`, `node:fs/promises`, `node:path`, `node:child_process`, `node:url`).
  - `peerDependencies`: `"*"` for host-provided Pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox`). Each is `optional` in `peerDependenciesMeta`, so npm never installs them into the root `node_modules`, where they would win over the host's jiti alias and load a second SDK copy. Never list them in `dependencies`/`devDependencies` or bundle them, and import them only by root specifier (no `.../dist/...` deep paths, which the alias table lacks); `test/release/host-alias.test.ts` enforces both.
  - Typecheck/test SDK: `devtools/package.json` pins the host's versions into `devtools/node_modules`, off the walk-up path from `dist/`. `tsconfig.json` `paths` points typecheck at it, and `test/devtools-resolve.mjs` (loaded with `--import` by `npm test` and by any test child process) points Node's resolution at it.
- **Dev tooling:** `node:test` + `node:assert/strict` (run serially with `--test-isolation=none`), `typescript` (`tsc --noEmit`), and `@biomejs/biome`.

## Invariants (Do Not Break)

1. **Never mutate `process.cwd()`:** Always pass explicit `cwd` to `createAgentSession` and tools. Helpers inherit their **spawner's** workspace path, never silently falling back to `coordinatorCwd`.
2. **Global recursion guard:** Anchor `AsyncLocalStorage<boolean>` on `globalThis[Symbol.for("pi-swarm.workerSpawnContext")]` so it survives Pi's `jiti({ moduleCache: false })` re-evaluation when spawning `share`/`branch` workers in a different `cwd`.
3. **Settle-and-prompt `swarm_wait` + auto-park:** Never hold an unresolved promise inside `swarm_wait`. Return `{ status: "parked", since, mentionsOnly }` immediately (the tool result sets `terminate: true`, so a park costs no further model turn) so `agent_settled` fires cleanly with no dangling `toolCall` in JSONL. Any live member settling without an explicit park auto-parks at `max(readSeq, board head)` (mentions-only), so a settled member only wakes on new mentions arriving after it settles. One exception: while turns started by a `mentions_only: false` park keep ending with unread posts from others, settling delivers them instead of parking, until the member calls `swarm_wait` and parks or asks for mentions only. A worker (not a monitor) that auto-parks having never posted gets one runtime notice to its spawner, since its reply reaches no one; `swarm_wait` waits without it.
4. **Zero per-turn `roster.json` I/O:** Live turn/park state (`spawning`, `working`, `waiting`, `parkedOn`, `parkedMode`, `readSeq`) lives in memory; `roster.json` is written only on durable membership changes (`add`, `kill`, `model`, `title`, `sessionFile`, `workspaceRecord`, a rejected spawn brief and the prompt that clears it, and `shutdown`).
5. **No slash-command interception on board prompts:** Always pass `{ expandPromptTemplates: false }` to `workerSession.prompt(...)` for briefs, wakeups, and switch notices.
6. **Clean-leaf `forkFrom`:** Fail fast if source `getSessionFile()` is `undefined` (`--no-session`). If the forked branch ends with an unresolved `toolCall`, append a synthetic `toolResult` before prompting the worker.
7. **Runtime `model` switch:** Omitted `name` resolves to the **caller**; omitted `model` defaults to the caller's current model. Worker self-switch calls `workerSession.setModel(model)` + persists to `roster.json` without changing state or calling `prompt(...)`; switching a `stopped` worker persists the new model for its next revival.
8. **Headless safety:** Skip all `ctx.ui.setWidget`, `ctx.ui.setStatus`, `ctx.ui.custom`, and `ctx.ui.notify` calls when `ctx.mode !== "tui"`.
9. **Tracked async handlers:** Never leave session event handlers or rejected-`prompt` `failWorker` recoveries detached. Track every handler promise for `dispose()`/`shutdown()` to drain, and guard both spawn and revival against concurrent `kill`.
10. **Plugin-agnostic & lean workers:** `pi-swarm` never references or hardcodes external plugins or workflows. Workers default to `workerExtensions: "none"` (built-in tools + the 4 swarm tools only) and receive any external instructions or file paths through their `brief`.

## Repository Layout

```text
docs/architecture/0_pi-swarm-extension.html   # Architecture contract (CT-1..CT-4, DC-1..DC-4)
src/
  board/        # CT-1: Flat BoardStore & unified wake router (DC-1)
  workspace/    # CT-3: WorkspaceManager (DC-2)
  runtime/      # CT-2: RosterStore, names, authorization, worker-session, worker-runtime, tools (DC-3)
  extension/    # CT-4: PiSwarmExtension entry, unified SwarmSession, watchdog (DC-4)
  ui/           # CT-4: Lean TUI widget & /swarm overlay (DC-4)
skills/
  swarm/SKILL.md
  swarm-pane/SKILL.md
  swarm-monitor/SKILL.md
scripts/        # preview-extension.ts: the /swarm-preview overlay over fake data (not shipped)
test/           # Unit & integration suites (node:test), run against src/
dist/           # Generated ESM build (tsc); the Pi entry point lives here
```

## Commands

```sh
npm test               # node --test --test-isolation=none "test/**/*.test.ts"
npm run typecheck      # tsc --noEmit
npm run format:check   # biome check .
npm run build          # clean + tsc -p tsconfig.build.json -> dist/
npm run preview        # pi -e ./scripts/preview-extension.ts (/swarm-preview over fake data)
pi install .           # install local package into Pi (needs a fresh dist/)
```

Tests import `src/` directly, so a build is not needed to run them; rebuild before `pi install .` or `pi -e .` after changing `src/`.

## Testing With Real Workers

Whenever pi-swarm is tested with real workers (a live session, not unit tests or fakes), use **only** the model `opencode-go/deepseek-v4.1-flash` for every worker, e.g. `swarm({ action: "add", name: "w1", model: "opencode-go/deepseek-v4.1-flash" })`. Do not run real-worker tests on any other model.

## Auditing

Before running an audit, read [`docs/audit.md`](docs/audit.md) for the invariant groups (A–G), the fix policy (delete, then restructure, then guard), the smallest-diff rule, evidence rules, `agy` parity diffing, and finding format.
