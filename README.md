# pi-swarm

A standalone [Pi](https://pi.dev) package adapting Antigravity's (`agy`) native swarm model to `@earendil-works/pi-coding-agent` (1.7.0+) using Pi's in-process SDK (`createAgentSession`).

## Features

- **Coordinator + Named Workers (`swarm`):** Spawn single, homogeneous (`n`), or sharded (`tasks`) workers — a batch spawns four at a time so its workspace and extension work overlaps, and every brief still lands in the order you asked for; inspect `status`; list `models` (the session's model scope, or the whole registry with `all: true`); switch `model` at runtime while preserving conversation history; `kill` workers permanently; set swarm `title`; spawn bounded helper workers.
- **Shared Message Board (`post_message`, `read_board`, `swarm_wait`):** Durable append-only JSONL board with monotonic `#seq`, `@mention` / `@all` / `@coordinator` routing, channels, and zero-cost idle parking with reactive wakeups. The board owns each member's read and write positions, a tail read, `since` window, or `seqs` lookup costs its result rather than the whole board, and a `board.jsonl` whose `seq`s do not ascend is quarantined at load instead of silently losing a wake.
- **Idle Memory Release (`idleTimeoutMs`):** A worker that stays idle can be suspended to free its live-worker slot, keeping its conversation on disk for the next `@mention` to revive.
- **Workspace Isolation (`inherit` / `share` / `branch`):** Run workers in the parent directory, a detached Git worktree (`share`), or an isolated local Git clone (`branch`), with containment-checked cleanup on `kill`.
- **Conversation Forking (`fork`):** Branch a new worker from the coordinator's or another member's persisted session via `SessionManager.forkFrom`.
- **Reload Durability:** A reload, switch, or fork of this process keeps the board and roster, and previously live workers transition to `stopped` and revive automatically on the next `@mention`; a clean quit prunes the session's managed workspaces and then removes its session directory, so the next Pi start begins a new swarm.
- **TUI Overview & Stall Monitor:** `/swarm` slash command, compact live widget, interactive overlay grouping workers by `plan.json` outcome `threads` (`skills/swarm-pane/SKILL.md`), and a dormant/resume stall watchdog (`skills/swarm-monitor/SKILL.md`).

## Requirements

- Node.js 24+
- Pi (`@earendil-works/pi-coding-agent`) 1.7.0+
- Git (required for `workspace: "share"` and `workspace: "branch"`)

## Install

The package ships plain ESM JavaScript in `dist/`, built from `src/`; `package.json` points `pi.extensions` at `./dist/extension/index.js`.

```sh
# Local checkout — `npm install` runs the build (prepare), or run it explicitly
npm install
npm run build
pi install .

# Or try for a single session (same build requirement)
pi -e .
```

npm sources publish `dist/` through `prepack`, and git sources build it through `prepare`, so no extra step is needed there. After editing `src/`, run `npm run build` again before `pi install .`, `pi -e .`, or `/reload`.

## Usage

Inside an interactive Pi session:

```text
/swarm <goal>     # Activate swarm mode and coordinate workers
/swarm            # Open the live Swarm Overview overlay when active
alt+s             # Open the same overlay while a swarm is active
```

In the overlay, `up`/`down` move the selection, `enter` opens the selected worker's whole transcript,
`k` asks to kill the selected worker (`y` confirms, any other key cancels), `r` refreshes,
`PgUp`/`PgDn` scroll, and `escape` closes it. In the transcript view, `up`/`down` move one line,
`PgUp`/`PgDn` one page, and `escape` returns to the overview. The overlay fills the terminal, and its
footer row names these keys until a notice or kill question replaces it.

The overlay is one compact page: a header with the title, live counts and newest `#seq`; the goal on
one line; the roster grouped by the plan's outcome `threads`, one row per member with a state mark
(`▶️` working, `⏸️` waiting, `🛑` stopped, `❌` killed, `⚪` spawning), its model, and a `▸` cursor on
the selected one; the last six board posts, one line each; and a three-line preview of the selected
worker's transcript. Headings, the selected row, and each state mark are painted with the host theme, so the
page reads with depth without spending a row on borders. The compact widget above the editor draws
only the summary line, and the footer status carries the newest board post instead of repeating it.

The overlay refreshes on the board and roster signals, not on a re-read of everything: a live worker's
transcript comes from its in-memory session, a stopped worker's from a bounded tail of its session file,
and `plan.json` is re-read only when the file changed (press `r` to force it).

Board tools (`post_message`, `read_board`, `swarm_wait`) stay inactive in normal Pi sessions and activate automatically when a swarm starts. Ending a coordinator turn parks it at the newest board post it can see, so the next `@coordinator` mention wakes it without a `swarm_wait` call of its own.

## Configuration

Every option has a working default, so nothing has to be configured. A host or an SDK consumer can pass them to `createSwarmExtension`; a Pi user sets them in `<agentDir>/pi-swarm.json` (`~/.pi/agent/pi-swarm.json` unless `--agent-dir`/`PI_CODING_AGENT_DIR` moved it):

```json
{
  "maxLiveWorkers": 4,
  "shutdownTimeoutMs": 5000,
  "idleTimeoutMs": 900000,
  "workerExtensions": ["~/extensions/worker-only.ts"],
  "watchdog": { "intervalMs": 60000 }
}
```

- `maxLiveWorkers` — live workers one swarm may hold at once; a positive integer, default `8`.
- `shutdownTimeoutMs` — the grace deadline a worker session gets before it is force-disposed; a positive integer, default `5000`.
- `idleTimeoutMs` — how long a worker may stay idle in `waiting` before its session is disposed and the member is suspended as `stopped`, freeing its live-worker slot while its conversation stays on disk for the next `@mention` to revive it; a non-negative integer in milliseconds, default never, and `0` also means never. Monitors are never suspended, because the stall watchdog prompts only a live one.
- `workerExtensions` — whether worker sessions load the host's other extensions: `"load"` (default) loads every one the host would discover, `"none"` loads none, and an array of paths loads only those files and nothing the host would discover. An empty array loads none. Each entry is trimmed, a leading `~/` is expanded, and an entry that is not a non-empty string makes the whole value unusable, so the default applies. A shared extension needs an absolute or `~/` path, because a relative one resolves against each worker session's own working directory, which differs for a `share` or `branch` worker. `"none"` — or an allowlist that leaves it out — keeps a second control plane, such as a globally registered orchestrator entry, out of every worker.
- `watchdog.intervalMs` — the stall watchdog's tick interval; a positive integer, default `60000`.

The file is read at each session start, so `/reload` picks up an edit. A value the SDK passes explicitly wins over the file field by field, and the SDK-only seams (the model runtime, the session factory, the watchdog's timer) never come from a file. An unknown key, a value of the wrong type, or malformed JSON is reported in the TUI and only that setting keeps its default; a missing file is not an error.

## Preview the overlay

`scripts/preview-extension.ts` mounts the real overlay over fake data, so the layout can be checked
without spending a token:

```sh
npm run preview          # pi -e ./scripts/preview-extension.ts
/swarm-preview
```

`up`/`down` select, `enter` opens a worker's transcript, `esc` walks back and then closes, and one
fake board post arrives every few seconds so the refresh path runs too. The script reads `src/`, so
an edit shows up on the next run without a build, and it ships with neither `dist/` nor the tarball.

## Architecture & Development

- Architecture specification: [`docs/architecture/0_pi-swarm-extension.html`](docs/architecture/0_pi-swarm-extension.html)
- Contributor & agent guide: [`AGENTS.md`](AGENTS.md)
- Build: `npm run build` (`tsc -p tsconfig.build.json`) emits `dist/` from `src/`; tests run against `src/` directly via Node's type-stripping.

### Implementation Order

1. **DC-1:** Package scaffold & `BoardStore` (`CT-1`)
2. **DC-2:** `WorkspaceManager` (`CT-3`)
3. **DC-3:** `SwarmOrchestrator` & `WorkerRuntime` (`CT-2`)
4. **DC-4:** `PiSwarmExtension`, TUI overview & `swarm-pane` / `swarm-monitor` skills (`CT-4`)
