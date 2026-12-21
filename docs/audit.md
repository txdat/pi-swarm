# Auditing `pi-swarm`

Audit **by invariant**, not by file or by feature. One agent runs the whole audit: it covers every invariant group (A–G) in order and states anything it left out of scope. It never spawns subagents or swarm workers, so every finding comes from evidence it gathered itself and the backlog has a single writer; one agent is slower than parallel auditors, but the ordered groups bound what a timed-out pass misses. [`docs/architecture/0_pi-swarm-extension.html`](architecture/0_pi-swarm-extension.html) is the contract; `AGENTS.md` and `README.md` are hypotheses that drift, so confirm every behavioral claim in `src/`. Keep one deduplicated backlog (a plan under `docs/plans/`), never one list per pass; the auditor deduplicates each finding against it before filing. `docs/plans/` is gitignored, so sync the deduplicated backlog to the durable tracking issue after a pass when it must outlive the checkout.

Every audit checks against the four core priorities of `pi-swarm`: **thinnest footprint**, **highest `agy` parity**, **highest performance**, and **highest token saving and cache stability**. Footprint is a priority, not a tiebreaker: an audit that makes the code correct by making it larger has met only half its goal.

**Scope:** the whole of `src/`, the bundled `skills/`, and the package manifest. The TUI (`src/ui/`, the `/swarm` widget and overlay, and their wiring in `src/extension/`) is an extension `agy` does not have, so it is exempt from `agy` parity only: no TUI behavior is a parity gap or a deletion candidate for lacking an `agy` counterpart. It is audited like any other code against footprint, performance, token saving, and every invariant group that reaches it (headless safety, view-only access to workers, zero polling timers, bounded reads). Unshipped `scripts/` and `devtools/` are out of scope; the architecture contract is the reference, not an audited target, except that a delete fix narrows it in the same change.

## Fix Policy

A defect is evidence that a design lets a class of bugs exist. Fix the class, not the instance. Choose the first kind of fix that applies, and record which kind it is:

1. **Delete.** If the failing path, option, or guarantee is not required by the contract's four priorities or by `agy` parity (for the TUI, by the contract alone), remove it and narrow the contract in the same change. A behavior nobody needs is not worth defending.
2. **Restructure** so the defect cannot occur:
   - **Serialize** instead of re-checking: operations on one member (`add`, `kill`, `model`, revival, monitor tick) run through one queue per member, and `shutdown` is a fence on every queue. A check of "is it still alive?" after an `await` marks a missing queue.
   - **Derive** instead of storing twice: a value with two owners (roster, board, runtime) gets one owner, and the others read it.
   - **Reconcile** instead of choreographing writes: when state on disk can be recomputed from deterministic paths (`<swarmDir>/worktrees|clones/<name>`, `sessions/`), compare it against the roster at open and at quit to find orphans and finish interrupted cleanup. Reconcile supplements durable intent; it never replaces it — a managed workspace record and removal intent are still persisted before creation/removal as CT-3 requires, so a crash leaves a recoverable marker.
   - **Merge** paths that implement the same concept, such as spawn and revival opening a session, so a fix lands once.
3. **Guard** locally, only when 1 and 2 do not apply. The finding states why they do not, and the guard carries a comment naming the invariant it protects.

A fix to a defect whose root cause already has a finding extends that finding. It never adds a second local guard beside the first.

## Smallest Diff

- Every fix is the **smallest diff that removes the root cause**: the fewest lines changed in `src/`, `skills/`, and the contract together, tests excluded. The fix kind above decides which fixes qualify (a guard qualifies only when no deletion or restructure applies); among those, the smallest diff wins. Unrelated cleanup never rides along with a fix.
- Every finding records its fix's diff size in `src/` lines (`+added −removed`).
- Measure size before and after each pass, core and TUI separately: `find src -name '*.ts' -not -path 'src/ui/*' | xargs cat | wc -l` and `cat src/ui/*.ts | wc -l`, plus the guard count in `src/runtime/worker-runtime.ts` (`grep -cE '"killed"|#closed|disposed|stillLive|#starting|#reserved'`). Report all three in the pass log; they show the trend, they are not a limit. The guard count is a proxy: a renamed variable or extracted helper can lower it without removing an invariant. When it falls, name which guards were deleted or replaced and what mechanism owns the invariant now, and record any new gate/queue checks added.

## Simplification Findings

Simplification is a finding type, not cleanup left for later: `S<n>` for code that can be removed or merged **without changing observable behavior**: duplicated paths, a guard made redundant by a queue or a single owner, a pass-through wrapper, an option nothing reads, a compatibility path for data no supported version writes. Each `S<n>` names the tests that prove behavior is unchanged and its diff size.

## Reachability and Accepted Risk

Severity needs a trigger that happens in practice: an LLM tool call through the normal schema, a user action, a process crash, a disk failure, or a concurrent session event — a wake, watchdog tick, shutdown, kill, or another tool call landing between two awaits of an operation in flight. State the trigger. A finding that needs two operations on the same member to land inside one `await` window is filed under its root cause (usually a missing queue) rather than as its own finding.

When the cheapest fix costs more than the impact is worth, record it as an **accepted risk** in the contract (see Pass Log & Accepted Risks) and do not file it again. A later pass reopens it only with new evidence.

## State Owners

A member's state has four owner domains across three modules. Defects cluster where they disagree, so check them together, and prefer a fix that removes an owner over one that keeps them in sync:

- **Durable roster** (`roster.json` in `src/runtime/roster.ts`): `status`, `model`, `sessionFile`, `workspaceRecord`, `spawnSeq`, `unbriefedSeq`, and shutdown-persisted `parkedOn`, `parkedMode`, `readSeq`.
- **Roster live state** (`src/runtime/roster.ts`): in-memory `spawning | working | waiting`.
- **Runtime lifecycle and live sessions** (`src/runtime/worker-runtime.ts`): `#live`, `#reserved`, `#starting`, `#spawning`, `#revivals`, and per-session flags such as `spawnChecks`; a queue or generation gate that replaces them takes over these owners in the same change.
- **Board state** (`src/board/board-store.ts`): park point (`#waits`), read cursors (`#readSeq`), delivered seqs above a held cursor (`#delivered`), and last-post status (`#lastPostSeq`, `#lastPostTs`).

## Invariant Groups (a pass covers all of them, one at a time)

- **A board:** append-only ascending `seq`; one wake per member per post (no double delivery between the parked and working paths); `readSeq` never advances past an unread post that wakes or addresses that member (it may cross skipped non-waking gaps, and a delivered post advances it once without re-delivery); every read path reachable from a tool schema is capped; code-stripped mention parsing, group prefixes, `@all`, unresolved-mention warnings; no post lost between a park point and the wake that ends it.
- **B roster/authorization:** `depth = spawner.depth + 1` within `maxDepth`; authority binds to identity, not name (name reuse); every mutating action checks `caller.status`; kill leaves orphans reported and group kill is not shadowed; live budget counted and reserved on both `spawn` and `#reopen`; `roster.json` written only on durable changes.
- **C runtime:** auto-park drops no mention; no detached handler or `void` promise; kill-safe spawn, revival, and in-flight `add`; `expandPromptTemplates: false` on every `prompt()`; failure paths (`prompt` rejection, `agent_end` error, `#failWorker`, pending flush); revival preconditions (`cwd` exists, `sessionFile`, `model`, live limit).
- **D workspace:** containment inside `<swarmDir>`; helpers inherit the **spawner's** workspace record; no managed workspace orphaned across kill, quit, crash, or retry; `share` checks out the spawner's `headSha`, not main `HEAD`; no cleanup under a live process.
- **E extension/lifecycle:** headless guard on every UI call; `quit`-only discard; a single process owns one `<swarmDir>`; coordinator wake debounces, never double-turns, and loses nothing between `agent_settled` and `agent_start`; watchdog dormancy and `unref`.
- **F token/perf:** static system-prompt prefix (no per-worker interpolation); prompt-cache stability: an append-only request prefix across wake, model switch, and revival, a static tool list for a session's lifetime, byte-identical system prompt and tool definitions across workers on the same `(cwd, model)`, an identical `swarm` tool definition for coordinator and workers (so a `fork` reuses the coordinator's cached history), and `sessionId` preserved across revival; output caps on every tool and wake path; turn count for the `add → brief → done → wake` flow; zero per-turn `roster.json` I/O; `ResourceLoaderCache` and global `ModelRuntime` cache hits across concurrent spawns and `share`/`branch` worktrees (no repeated disk scans); `SPAWN_CONCURRENCY = 4` batch concurrency; O(log N + result) board reads; zero polling timers on idle widgets or parked workers.
- **G footprint:** empty runtime `dependencies` (Node built-ins only; never bundle or depend on Pi `peerDependencies`); lean worker defaults (`workerExtensions: "none"`, `workerSkills: "none"`, `workerContextFiles: "none"`, pinned built-ins + 4 swarm tools only, plugin-agnostic); no dead code, redundant pass-through wrappers, or speculative abstractions; no duplicated paths for one concept; guard density trending down, not up, across passes.

## Evidence & Measurement

- **Evidence strength:** a reproducible executable probe or measured number first; `file:line` alone only for a local, unambiguous defect whose trigger and flow are visible there. Any conclusion about two modules interacting needs a probe — `node <probe>.ts` runs `src/` directly under Node 24 type-stripping with absolute imports and no build, and the fake-session fixtures (`test/board/fixture.ts`, `test/runtime/spawn-fixture.ts`, `test/extension/fixture.ts`) exercise full spawn/wake/revive/kill flows without an LLM. Record the probe path/command and result; keep probes in the task's temporary directory and report kept paths.
- **Token surface:** measure by importing `createWorkerTools` / `workerSystemPrompt` and reading exact schema and description lengths; never estimate it.
- **`agy` parity is measurable:** `agy` ships as a Node single-executable app, so extracting it once at the start of the pass (`strings -n 8 "$(command -v agy)" > <task tmp dir>/agy.strings`) exposes its real tool schemas, descriptions, system prompts, and monitor skill. Record the `agy` binary path and version or hash with the extraction. Diff against those, not against memory. A behavior outside the TUI that `agy` lacks is a deletion candidate (fix kind 1) unless a core priority requires it.
- **Cache stability:** measure cache stability with the faux provider's `usage.cacheRead`/`cacheWrite` and a response factory that captures `context.messages`, across wake, model switch, revival, fork, and `share`. Report the first differing message and the system sections or `toolsAdded`/`toolsRemoved` that differ. Faux caches per `sessionId`, so cross-session reuse (fork, worker-to-worker) is judged from the request diff plus the pi-ai adapter, never from faux `cacheRead`.
- **Performance claims** cite a before/after measurement of the same workload on the same environment, with warm-up and repetitions (raw runs or median); without one, report them as unverified.

## Tests

A test protects observable behavior: what a member, the board, the roster, or the disk shows after an operation. When a restructure makes an interleaving impossible (a queue removes "kill lands between step X and step Y"), replace the test that pinned that interleaving with one that asserts the outcome, such as "a kill during spawn leaves no worktree and no live session". Never keep a guard only because a test reaches into it.

## Pass Log & Accepted Risks

- The pass log lives in the deduplicated backlog, synced to the durable tracking issue when shared. It records the commit or range audited, each invariant group covered and any omitted as out of scope, the three measurements from Smallest Diff, each finding's status and fix diff size, and the accepted risks.
- An accepted-risk entry in the contract records its trigger, impact, why the cheapest fix costs more than the impact is worth, and what new evidence would reopen it.

## Adversarial Scenarios (run each against the groups it affects)

Reload/resume mid-turn; two processes on one `sessionId`; kill while spawn or revival is in flight; `maxLiveWorkers` saturated; failed model or quota; a monitor whose own turn runs long; an empty board versus a 10k-post board.

## Finding Format & Rules

- **Format:** `F<n> [P0|P1|P2] root cause — symptoms (each with its trigger) / evidence (probe, number, or file:line) / impact / fix: kind (delete | restructure | guard), summary, diff size in `src/` lines / test that protects the behavior`. Simplification findings use `S<n> — what is removed or merged / proof of unchanged behavior (tests) / diff size in `src/` lines`.
- **Severity:** **P0** is data loss, a lost wake, an authority leak, or an uncapped token path reachable from a tool schema; **P1** is protocol drift that costs turns, parity, or performance; **P2** is startup cost, footprint cleanup, UI, or configuration.
- **Do not:** audit by reading `README.md` or `AGENTS.md`; infer coverage from test counts; propose a feature from `agy` without its token and footprint cost; re-audit the same invariant group under a new headline and count it as a new finding; split one root cause into several findings; or propose a guard where a deletion or restructure applies.
