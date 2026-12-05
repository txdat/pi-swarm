# AGENTS.md

`pi-swarm` is a standalone Pi package (`@earendil-works/pi-coding-agent` 1.7.0+) that adapts Antigravity's (`agy`) native swarm model to Pi: a coordinator and named workers sharing an append-only message board, reactive `@mention` wakeups, Git workspace isolation (`inherit` / `share` / `branch`), conversation forking, runtime model switching, helper delegation, stall monitoring, and a `/swarm` TUI overview.

## Architecture

The system design contract lives in [`docs/architecture/0_pi-swarm-extension.html`](docs/architecture/0_pi-swarm-extension.html). Read it before planning or implementing any contract; an `approved` document is frozen, so a change needs the user to return it to `draft` first:

- **`CT-1` (`src/board/`)**: `BoardStore` — serialized JSONL (`board.jsonl`), `post_message({ text, channel? })`, `read_board({ since?, limit?, seqs?, channel?, status? })`, `swarm_wait({ since, mentions_only? })`, `@mention`/channel visibility, settle-and-prompt park subscriptions, strictly ascending `seq` enforced at load, tail/`since`/`seqs` reads bounded by the result rather than the board, the one owner of each member's live park and `readSeq`/`lastPostSeq` (they are not in `roster.json`, which records a park point only on a `stopped` row), and `memberTable`, the one status-row projection that both `read_board({ status: true })` and `swarm({ action: "status" })` report.
- **`CT-2` (`src/runtime/`)**: `SwarmOrchestrator` & `WorkerRuntime` — in-process Pi SDK (`createAgentSession`), `swarm` actions (`add`/`n`/`tasks`/`fork`/`channels`/`role`, `status`, `models`, `model`, `kill`, `title`), a batch's spawns under `SPAWN_CONCURRENCY` with briefs in input order (`SpawnBriefOrder`), a kill inside the spawn window ending that spawn instead of resurrecting it, helper authorization & survival across spawner kill, `globalThis`-anchored recursion guard, clean-leaf `SessionManager.forkFrom`, `stopped` worker revival & the `idleTimeoutMs` suspension that feeds it, an open-time `retryPendingCleanup` that removes a `killed` member's workspace whose record still reads `cleanupPending: true` and clears only that flag.
- **`CT-3` (`src/workspace/`)**: `WorkspaceManager` — `inherit` (no-op cleanup), `share` (`git worktree add --detach HEAD`), `branch` (`git clone --local`), unborn `HEAD` check, containment-checked cleanup, and the prune-before-delete rule a quit follows: `WorkspaceManager.cleanup` runs for every managed record whose workspace still exists before the session directory that records it is removed.
- **`CT-4` (`src/extension/`, `src/ui/`, `skills/`)**: `PiSwarmExtension` — `session_start`/`session_shutdown` durability & grace-deadline disposal (default 5 s), the `quit`-only removal of this session's swarm directory (a `reload`, `new`, `resume`, or `fork` shutdown keeps the board and roster for the next `session_start` in the same process), `<agentDir>/pi-swarm.json` settings (`maxLiveWorkers`, `workerExtensions` as `"load" | "none" | string[]`, `shutdownTimeoutMs`, `idleTimeoutMs`, `watchdog.intervalMs`), `pi.setActiveTools` lazy activation, `/swarm` TUI widget & overlay (`plan.json` `threads` behind an `mtimeMs:size` cache, a live member's transcript from memory and a stopped member's from a bounded file tail, clickable `Screenshot:` paths, headless guard), bundled `skills/swarm-pane/SKILL.md` & `skills/swarm-monitor/SKILL.md`, dormant/resume watchdog timer.

## Stack & Toolchain Constraints

- **Runtime:** Node.js 24+ (ESM) and Pi 1.7.0+.
- **Build:** `src/` stays the source of truth and runs unbundled under Node 24 type-stripping (tests) — no bundler. `npm run build` runs `tsc -p tsconfig.build.json` to emit plain ESM JavaScript plus source maps into `dist/`, the artifact Pi and npm consumers load. `tsconfig.build.json` sets `rewriteRelativeImportExtensions`, so the `.ts` relative imports are emitted as `.js`.
- **Pi entry point:** `package.json` `pi.extensions` points at `./dist/extension/index.js`, so `dist/` must exist before `pi install .` / `pi -e .` for a local checkout; `prepare` and `prepack` build it for `npm install` and for git/npm installs. Never point `pi.extensions` back at `src/`.
- **Erasable TypeScript:** Use `import type` (`verbatimModuleSyntax`), `.ts` extensions in relative imports, and no `enum`, `namespace`, or constructor parameter properties.
- **Dependencies:**
  - `dependencies`: empty (Node built-ins only: `node:async_hooks`, `node:fs/promises`, `node:path`, `node:child_process`, `node:url`).
  - `peerDependencies`: `"*"` for host-provided Pi packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox`). Never list them in `dependencies` or bundle them.
- **Dev tooling:** `node:test` + `node:assert/strict` (run serially with `--test-isolation=none`), `typescript` (`tsc --noEmit`), and `@biomejs/biome`.

## Invariants (Do Not Break)

1. **Never mutate `process.cwd()`:** Always pass explicit `cwd` to `createAgentSession` and tools.
2. **Global recursion guard:** Anchor `AsyncLocalStorage<boolean>` on `globalThis[Symbol.for("pi-swarm.workerSpawnContext")]` so it survives Pi 1.7.0's `jiti({ moduleCache: false })` re-evaluation when spawning `share`/`branch` workers in a different `cwd`.
3. **Settle-and-prompt `swarm_wait`:** Never hold an unresolved promise inside the `swarm_wait` tool call. Return `{ status: "parked", since, mentionsOnly }` immediately so `agent_settled` fires cleanly with no dangling `toolCall` in JSONL.
4. **No slash-command interception on board prompts:** Always pass `{ expandPromptTemplates: false }` to `workerSession.prompt(...)` for briefs, wakeups, and switch notices.
5. **Clean-leaf `forkFrom`:** Fail fast if source `getSessionFile()` is `undefined` (`--no-session`). If the forked branch ends with an unresolved `toolCall`, append a synthetic `toolResult` before prompting the worker.
6. **Runtime `model` switch:** Omitted `name` always resolves to the **caller**. Worker self-switch calls `workerSession.setModel(model)` + updates `roster.json` and returns in the tool result without changing state or calling `prompt(...)`.
7. **Headless safety:** Skip all `ctx.ui.setWidget`, `ctx.ui.setStatus`, and `ctx.ui.custom` calls when `ctx.mode !== "tui"`.
8. **Tracked session events:** Never start a session event handler detached (`void this.#onEvent(...)`). Every subscription goes through `WorkerRuntime.#observe`, which keeps the handler's promise for `dispose()`/`shutdown()` to drain and reports a failure instead of letting an unhandled rejection end the host process.

## Repository Layout

```text
docs/architecture/0_pi-swarm-extension.html   # Architecture contract (CT-1..CT-4, DC-1..DC-4)
src/
  board/        # CT-1: BoardStore (DC-1)
  workspace/    # CT-3: WorkspaceManager (DC-2)
  runtime/      # CT-2: SwarmOrchestrator, WorkerRuntime, bound tools (DC-3)
  extension/    # CT-4: PiSwarmExtension entry, settings, lifecycle, watchdog (DC-4)
  ui/           # CT-4: TUI widget & /swarm overlay (DC-4)
skills/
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
