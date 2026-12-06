# pi-swarm

A standalone, thin [Pi](https://pi.dev) package adapting Antigravity's (`agy`) native swarm model to `@earendil-works/pi-coding-agent` (1.8.0+) using Pi's in-process SDK (`createAgentSession`).

## Features

- **Coordinator + Named Workers (`swarm`):** Spawn single, homogeneous (`n`), or sharded (`tasks`) workers — batches spawn up to 4 concurrently while preserving brief order; address or kill a numbered pool by prefix (`@<prefix>`, `kill({ name: "<prefix>" })`); inspect `status` (including real coordinator state and each worker's workspace path); list `models` (session scope, or full registry with `all: true`); switch `model` at runtime (omitted `name` targets caller, omitted `model` uses caller's model); set swarm `title`; delegate bounded helper workers that inherit their spawner's workspace.
- **Flat Shared Message Board (`post_message`, `read_board`, `swarm_wait`):** Durable append-only JSONL board with monotonic `#seq`, `@name` / `@<prefix>` / `@all` / `@coordinator` addressing, `head`-aware O(log N + result) reads, compact text tool outputs (saving ~40–65% transcript tokens), auto-park on turn settle (no mandatory trailing `swarm_wait` turn), ~150 ms coordinator wake coalescing, and a single unified reactive wakeup router with zero per-turn `roster.json` disk writes.
- **Workspace Isolation (`inherit` / `share` / `branch`):** Run workers in the spawner's directory, a detached Git worktree (`share`), or an isolated local Git clone (`branch`), with containment-checked cleanup on `kill` and open-time retry for locked paths.
- **Conversation Forking (`fork`):** Branch a new worker from the coordinator's or another member's persisted session via `SessionManager.forkFrom` with automatic clean-leaf settlement.
- **Reload Durability & Clean Quit:** Reload, switch, or fork keeps the board and roster, transitioning live workers to `stopped` (preserving park point and `mentionsOnly` mode) for automatic revival on the next `@mention`; a clean `quit` prunes managed workspaces and removes the session directory.
- **Lean TUI Overview & Bundled Skills:** `/swarm` slash command, reactive 1-line compact widget (zero polling timers), `/swarm` overlay grouping workers by `plan.json` outcome `threads`, and bundled `swarm`, `swarm-pane`, and `swarm-monitor` skills (name-based `monitor`/`monitor-N` with a 3-minute dormant/resume watchdog).

## Requirements

- Node.js 24+
- Pi (`@earendil-works/pi-coding-agent`) 1.8.0+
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

In the overlay, `r` refreshes `plan.json`, `PgUp`/`PgDn` scroll, and `escape` closes it. The overlay shows one compact page: a header with the title, live counts, and newest `#seq`; the goal on one line; the roster grouped by `plan.json` outcome `threads` (falling back to a flat roster) with state marks (`▶️` working, `⏸️` waiting, `🛑` stopped, `❌` killed, `⚪` spawning) and models; and the last six board posts with clickable `Screenshot:` links. The compact widget above the editor updates reactively on board/roster events (no polling timer), and the footer status shows the newest board post.

Board tools (`post_message`, `read_board`, `swarm_wait`) stay inactive in normal Pi sessions and activate automatically when a swarm starts. Ending a turn auto-parks the coordinator or worker (mentions-only unless an explicit `swarm_wait` is already registered), so the next `@mention` wakes it immediately.

## Configuration

Every option has a working default, so nothing has to be configured. A host or SDK consumer can pass options to `createSwarmExtension`; a Pi user sets them in `<agentDir>/pi-swarm.json` (`~/.pi/agent/pi-swarm.json` unless `--agent-dir`/`PI_CODING_AGENT_DIR` moved it):

```json
{
  "maxLiveWorkers": 8,
  "shutdownTimeoutMs": 5000,
  "workerExtensions": "none",
  "watchdogIntervalMs": 180000
}
```

- `maxLiveWorkers` — live workers one swarm may hold at once; positive integer, default `8`.
- `shutdownTimeoutMs` — grace deadline before a worker session is force-disposed on shutdown; positive integer, default `5000`.
- `workerExtensions` — whether worker sessions load other host extensions: `"none"` (default, avoiding unrelated host tool-schema overhead across workers) or `"load"` (load all host-discovered extensions).
- `watchdogIntervalMs` — stall watchdog tick interval in milliseconds when a `monitor`/`monitor-N` worker is live; positive integer, default `180000` (3 minutes).

The file is read at each session start, so `/reload` picks up edits. Explicit SDK options win field by field. Invalid JSON or wrong types warn in TUI mode and fall back to defaults; a missing file is not an error.

## Preview the overlay

`scripts/preview-extension.ts` mounts the real overlay over fake data without spending LLM tokens:

```sh
npm run preview          # pi -e ./scripts/preview-extension.ts
/swarm-preview
```

## Architecture & Development

- Architecture specification: [`docs/architecture/0_pi-swarm-extension.html`](docs/architecture/0_pi-swarm-extension.html)
- Contributor & agent guide: [`AGENTS.md`](AGENTS.md)
- Build: `npm run build` (`tsc -p tsconfig.build.json`) emits `dist/` from `src/`; tests run against `src/` directly via Node's type-stripping.

### Implementation Order

1. **DC-1:** Flat `BoardStore` & unified wake router (`CT-1`)
2. **DC-2:** `WorkspaceManager` (`CT-3`)
3. **DC-3:** Consolidated runtime, in-memory turn state & exact `agy` tools (`CT-2`)
4. **DC-4:** Unified `SwarmSession`, name-based watchdog, lean TUI & bundled skills (`CT-4`)
