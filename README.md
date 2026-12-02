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

```sh
# Local checkout
pi install ./pi-swarm

# Or try for a single session
pi -e ./pi-swarm
```

## Usage

Inside an interactive Pi session:

```text
/swarm <goal>     # Activate swarm mode and coordinate workers
/swarm            # Open the live Swarm Overview overlay when active
```

Board tools (`post_message`, `read_board`, `swarm_wait`) stay inactive in normal Pi sessions and activate automatically when a swarm starts.

## Architecture & Development

- Architecture specification: [`docs/architecture/0_pi-swarm-extension.html`](docs/architecture/0_pi-swarm-extension.html)
- Contributor & agent guide: [`AGENTS.md`](AGENTS.md)

### Implementation Order

1. **DC-1:** Package scaffold & `BoardStore` (`CT-1`)
2. **DC-2:** `WorkspaceManager` (`CT-3`)
3. **DC-3:** `SwarmOrchestrator` & `WorkerRuntime` (`CT-2`)
4. **DC-4:** `PiSwarmExtension`, TUI overview & `swarm-pane` / `swarm-monitor` skills (`CT-4`)
