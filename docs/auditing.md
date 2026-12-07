# Auditing `pi-swarm`

Audit **by invariant**, not by file or by feature: declare which invariant group is in scope, and state what is out of scope. [`docs/architecture/0_pi-swarm-extension.html`](architecture/0_pi-swarm-extension.html) is the contract; `AGENTS.md` and `README.md` are hypotheses that drift, so confirm every behavioral claim in `src/`. Keep one deduplicated backlog (a plan under `docs/plans/`), never one list per pass; when auditing in parallel via a swarm, workers stay read-only and post findings on the board while only the coordinator deduplicates and updates the backlog.

Every audit checks against the four core priorities of `pi-swarm`: **thinnest footprint**, **highest `agy` parity**, **highest performance**, and **highest token saving**.

## State Owners

A member's state has four owners across three modules. Defects cluster where they disagree, so check them together:

- `roster.json` durable `status` and in-memory `#liveStates` (`src/runtime/roster.ts`)
- board park point and `readSeq` (`src/board/board-store.ts`)
- runtime `#live` sessions and `#reserved` slots (`src/runtime/worker-runtime.ts`)

## Invariant Groups (audit one group per pass)

- **A board:** append-only ascending `seq`; one wake per member per post (no double delivery between the parked and working paths); `readSeq` advances only for posts actually delivered to that member; every read path reachable from a tool schema is capped; code-stripped mention parsing, group prefixes, `@all`, unresolved-mention warnings; no post lost between a park point and the wake that ends it.
- **B roster/authorization:** `depth = spawner.depth + 1` within `maxDepth`; authority binds to identity, not name (name reuse); every mutating action checks `caller.status`; kill leaves orphans reported and group kill is not shadowed; live budget counted and reserved on both `spawn` and `#reopen`; `roster.json` written only on durable changes.
- **C runtime:** auto-park drops no mention; no detached handler or `void` promise; kill-safe spawn, revival, and in-flight `add`; `expandPromptTemplates: false` on every `prompt()`; failure paths (`prompt` rejection, `agent_end` error, `#failWorker`, pending flush); revival preconditions (`cwd` exists, `sessionFile`, `model`, live limit).
- **D workspace:** containment inside `<swarmDir>`; helpers inherit the **spawner's** workspace record; `cleanupPending` never lost across kill/quit/retry; `share` checks out the spawner's `headSha`, not main `HEAD`; no cleanup under a live process.
- **E extension/lifecycle:** headless guard on every UI call; `quit`-only discard; a single process owns one `<swarmDir>`; coordinator wake debounces, never double-turns, and loses nothing between `agent_settled` and `agent_start`; watchdog dormancy and `unref`.
- **F token/perf:** static system-prompt prefix (no per-worker interpolation); output caps on every tool and wake path; turn count for the `add → brief → done → wake` flow; zero per-turn `roster.json` I/O; `ResourceLoaderCache` and global `ModelRuntime` cache hits across concurrent spawns and `share`/`branch` worktrees (no repeated disk scans); `SPAWN_CONCURRENCY = 4` batch concurrency; O(log N + result) board reads; zero polling timers on idle widgets or parked workers.
- **G footprint:** empty runtime `dependencies` (Node built-ins only; never bundle or depend on Pi `peerDependencies`); lean worker defaults (`workerExtensions: "none"`, `workerSkills: "none"`, `workerContextFiles: "none"`, pinned built-ins + 4 swarm tools only, plugin-agnostic); no dead code, redundant pass-through wrappers, or speculative abstractions.

## Evidence & Measurement

- **Evidence strength, in order:** an executable probe, then a number, then `file:line`. Any conclusion about two modules interacting needs a probe — `node <probe>.ts` runs `src/` directly under Node 24 type-stripping with absolute imports and no build, and the fake-session fixtures (`test/board/fixture.ts`, `test/runtime/spawn-fixture.ts`, `test/extension/fixture.ts`) exercise full spawn/wake/revive/kill flows without an LLM.
- **Token surface:** measure by importing `createWorkerTools` / `workerSystemPrompt` and reading exact schema and description lengths; never estimate it.
- **`agy` parity is measurable:** `agy` ships as a Node single-executable app, so extracting it once (coordinator runs `strings -n 8 "$(command -v agy)" > /tmp/agy.strings` before fanning out workers) exposes its real tool schemas, descriptions, system prompts, and monitor skill. Diff against those, not against memory.

## Adversarial Scenarios (run those affecting the group in scope)

Reload/resume mid-turn; two processes on one `sessionId`; kill while spawn or revival is in flight; `maxLiveWorkers` saturated; failed model or quota; a monitor whose own turn runs long; an empty board versus a 10k-post board.

## Finding Format & Rules

- **Format:** `F<n> [P0|P1|P2] invariant — trigger / evidence (probe, number, or file:line) / impact / minimal fix with size / test that protects it`.
- **Severity:** **P0** is data loss, a lost wake, an authority leak, or an uncapped token path reachable from a tool schema; **P1** is protocol drift that costs turns, parity, or performance; **P2** is startup cost, footprint cleanup, UI, or configuration.
- **Do not:** audit by reading `README.md` or `AGENTS.md`; infer coverage from test counts; propose a feature from `agy` without its token and footprint cost; or re-audit the same invariant group under a new headline and count it as a new finding.
