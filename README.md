# pi-swarm

A standalone [Pi](https://pi.dev) package adapting Antigravity's (`agy`) native swarm model to `@earendil-works/pi-coding-agent` (1.7.0+) using Pi's in-process SDK (`createAgentSession`).

## Features

- **Coordinator + Named Workers (`swarm`):** Spawn single, homogeneous (`n`), or sharded (`tasks`) workers; inspect `status`; list `models`; switch `model` at runtime while preserving conversation history; `kill` workers permanently; set swarm `title`; spawn bounded helper workers.
- **Shared Message Board (`post_message`, `read_board`, `swarm_wait`):** Durable append-only JSONL board with monotonic `#seq`, `@mention` / `@all` / `@coordinator` routing, channels, and zero-cost idle parking with reactive wakeups.
- **Workspace Isolation (`inherit` / `share` / `branch`):** Run workers in the parent directory, a detached Git worktree (`share`), or an isolated local Git clone (`branch`), with containment-checked cleanup on `kill`.
- **Conversation Forking (`fork`):** Branch a new worker from the coordinator's or another member's persisted session via `SessionManager.forkFrom`.
- **Reload Durability:** Board posts and roster persist across Pi restarts; previously live workers transition to `stopped` and revive automatically on the next `@mention`.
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
```

Board tools (`post_message`, `read_board`, `swarm_wait`) stay inactive in normal Pi sessions and activate automatically when a swarm starts.

## Relationship to dev-mcp

[`dev-mcp`](https://github.com/txdat/dev-mcp) also hands work to named workers, and the two are not interchangeable. `pi-swarm` runs Pi peers **in this session**: named members share an append-only board, wake each other with `@mention`, fork conversations, and switch models, and the swarm ends with the Pi process. `dev-mcp` runs workers **out of process**, as durable tasks in systemd scopes with sandboxes, spend caps, and flow-backed phases that survive a worker crash or a lost session.

Keep one control plane per session:

- `pi-swarm` for parallel exploration, review, or repair among Pi peers that talk to each other through the board.
- `dev-mcp` for work that must outlive the session, needs OS isolation or a spend cap, or follows a `flow`.
- Never nest them. A swarm worker must not own `dev-mcp` tasks, and a `dev-mcp` worker never loads extensions, which its runtime relies on.

A `dev-mcp` session activates its pi orchestrator entry explicitly, with `pi -e <checkout>/extensions/pi/orchestrator/ext/dev-mcp.ts`, and never from the `extensions` list in `~/.pi/agent/settings.json`. A settings entry loads in every Pi session and is inherited by the sessions another host creates in Pi's own process, swarm workers included ([#36](https://github.com/txdat/pi-swarm/issues/36)).

## Architecture & Development

- Architecture specification: [`docs/architecture/0_pi-swarm-extension.html`](docs/architecture/0_pi-swarm-extension.html)
- Contributor & agent guide: [`AGENTS.md`](AGENTS.md)
- Build: `npm run build` (`tsc -p tsconfig.build.json`) emits `dist/` from `src/`; tests run against `src/` directly via Node's type-stripping.

### Implementation Order

1. **DC-1:** Package scaffold & `BoardStore` (`CT-1`)
2. **DC-2:** `WorkspaceManager` (`CT-3`)
3. **DC-3:** `SwarmOrchestrator` & `WorkerRuntime` (`CT-2`)
4. **DC-4:** `PiSwarmExtension`, TUI overview & `swarm-pane` / `swarm-monitor` skills (`CT-4`)
