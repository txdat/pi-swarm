<p align="center">
  <img src="icon.svg" alt="pi-swarm" width="180" height="180" />
</p>

<h1 align="center">pi-swarm</h1>

<p align="center">
  A standalone, thin <a href="https://pi.dev">Pi</a> package that brings Antigravity's (<code>agy</code>) native swarm model to <code>@earendil-works/pi-coding-agent</code> (1.10.0+) — coordinate named parallel workers over a shared message board, with isolated Git workspaces, a live TUI overview, and optional external ACP CLI workers.
</p>

## Quick Start

**Requirements:** Node.js 24+, Pi (`@earendil-works/pi-coding-agent`) 1.10.0+, and Git (for `share`/`branch` workspaces).

```sh
# Install from a local checkout (`npm install` runs the build via `prepare`)
npm install
pi install .

# Or try for a single session
pi -e .
```

Inside an interactive Pi session:

```text
/swarm <goal>     # Activate swarm mode and coordinate workers
/swarm            # Open the live Swarm Overview overlay when active
alt+s             # Open the same overlay while a swarm is active
```

## Key Features

- **Named parallel workers (`swarm`):** Spawn single, homogeneous (`n`), or sharded (`tasks`) workers (up to 4 concurrently); address or kill pools by prefix (`@<prefix>`, `kill({ name: "<prefix>" })`); inspect status, list/switch models (`:<thinking>` supported), set titles, reuse cleaned `killed` names, and spawn bounded helper workers.
- **Shared append-only board (`post_message`, `read_board`, `swarm_wait`):** Monotonic `#seq` JSONL log with `@name`/`@<prefix>`/`@all`/`@coordinator` addressing, `[done]` auto-waking the spawner, automatic `notes/<seq>.md` offloading above `2,000` chars (inline delivery up to `10,000` chars), auto-park on turn settle, mid-turn steering, and ~150 ms coordinator wake coalescing.
- **Workspace isolation (`inherit` / `share` / `branch`):** Run workers in the spawner's cwd, a detached Git worktree (`share`), or an isolated local Git clone (`branch`), with containment-checked cleanup on `kill` and `quit`.
- **Conversation forking (`fork`):** Branch a new Pi worker from the coordinator or another member's persisted session instead of starting cold.
- **External ACP workers (`<agent>#`):** Run workers on `agy` (built in) or any configured ACP CLI over stdio with automatic reply posting and mid-turn inject steering (`steer: "inject"` by default).
- **Reload durability & clean quit:** `reload`, `new`, `resume`, and `fork` preserve the board, roster, and worktrees (`stopped` workers revive on the next mention); `quit` prunes managed workspaces and removes the session directory.
- **Lean TUI & bundled skills:** Reactive 1-line widget (zero polling timers), `/swarm` overlay with `plan.json` outcome threads and read-only worker transcripts, plus bundled `swarm`, `swarm-pane`, and `swarm-monitor` skills.

## Usage

`swarm` and the board tools (`post_message`, `read_board`, `swarm_wait`) are active from session start so starting or ending a swarm never invalidates the provider's prompt cache. Ending a turn auto-parks the coordinator or worker at zero idle cost until the next `@mention` arrives (call `swarm_wait({ mentions_only: false })` to wake on any post).

### `/swarm` Overlay Controls

| Key | Action |
|---|---|
| `↑` / `↓` | Select a worker (or scroll a line inside a transcript) |
| `enter` | Open the selected worker's read-only transcript (live or from saved session file, last 200 messages) |
| `PgUp` / `PgDn` / wheel | Scroll overview or transcript (mouse wheel works in Pi's fullscreen mode) |
| `app.tools.expand` | Expand or collapse tool rows inside a transcript (`ctrl+o` by default) |
| `r` | Reload `<swarmDir>/plan.json` |
| `esc` | Return from transcript to overview, or close the overlay |

The overlay shows the swarm header, `plan.json` goal and outcome `threads` (falling back to a flat roster) with state marks (`●` working, `○` waiting, `■` stopped, `✗` killed, `◌` spawning), and the last six board posts with clickable `Screenshot:` links.

## External ACP Workers (`<agent>#`)

Write a worker's `model` as `<agent>#<model>[:<thinking>]` to run it on an Agent Client Protocol (ACP) CLI over stdio instead of Pi:

- **Built-in `agy#`:** `agy#<model>[:<thinking>]` works out of the box with zero configuration using the user's `agy` CLI.
- **Custom ACP CLIs:** Add other agents under `acpAgents` in `<agentDir>/pi-swarm.json` (see [Configuration](#configuration)).
- **Board integration:** ACP workers have no Pi history or swarm tools. Each turn's last reply posts automatically to the spawner (or `coordinator` once the spawner is killed), an empty turn posts one notice there, and a mid-turn `@mention` injects another `session/prompt` into the running turn (no cancel, so running tools finish) unless the agent sets `steer: "queue"` to wait for the turn to finish; a refused inject falls back to delivery on the next turn.
- **Limits:** `swarm({ action: "models" })` never lists ACP refs; there is no fallback to Pi; `fork` (into or from ACP), ACP coordinators, ACP monitors, and switching across runtimes or between different ACP agents are refused before changing state. Tokens are recorded under `provider: <agent>` at zero cost, and saved transcripts, hibernation, revival, and same-agent model switches work like Pi workers.

## Configuration

Every option has a working default. Pass options to `createSwarmExtension` in SDK mode, or edit `<agentDir>/pi-swarm.json` (`~/.pi/agent/pi-swarm.json` unless `--agent-dir`/`PI_CODING_AGENT_DIR` moves it). The file is read on each `session_start`, so `/reload` picks up edits; explicit SDK options win field by field, and invalid entries warn in TUI mode and fall back to defaults.

| Option | Default | Description |
|---|---|---|
| `maxLiveWorkers` | `8` | Maximum live workers per swarm (positive integer). |
| `shutdownTimeoutMs` | `5000` | Grace deadline (ms) before force-disposing workers on shutdown. |
| `workerExtensions` | `"none"` | `"none"` (built-in tools + 4 swarm tools only), `"load"` (all host extensions), or an array of extension paths to load without host discovery. |
| `workerSkills` | `"none"` | `"none"` (monitors still get `swarm-monitor`) or `"inherit"`. |
| `workerContextFiles` | `"none"` | `"none"` or `"inherit"` (load `AGENTS.md` / project context files). |
| `workerThinkingLevel` | *(unset)* | Default worker thinking level (`"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`); overridden by `:<thinking>`. |
| `watchdogIntervalMs` | `180000` | Stall watchdog tick interval (ms) while a `monitor`/`monitor-N` worker is live. |
| `showBanner` | `false` | Draw the Sierpiński π banner in the `/swarm` overview when the viewport is wide and tall enough. |
| `debug` | `false` | Keep the swarm session directory (`<agentDir>/swarm/<sessionId>/`) on disk after `quit` instead of removing it. |
| `acpAgents` | `{ "agy": … }` | Map of `<agent>` names (`/^[a-z0-9][a-z0-9_-]*$/`) to ACP profiles, replacing each overridden agent's whole profile over the built-in `agy` preset. |

### `acpAgents` Profile Fields

- `command` *(required)* — non-empty array of non-empty strings spawned directly as the ACP stdio server. No shell runs it, so `~` is not expanded: write a script path as an absolute path. The server must support `session/set_model`, and `session/set_config_option` for `:<thinking>`.
- `systemPromptMode` *(optional)* — `"prepend"` (default; prepends worker instructions to turn 1 of a new session) or `"antigravity-meta"` (built-in `agy` default; sends `_meta.antigravity.systemPrompt.append` on `session/new`).
- `thinkingConfigId` *(optional)* — ACP `session/set_config_option` `configId` for `:<thinking>` and `workerThinkingLevel` (built-in `agy`: `"thought_level"`); when omitted, global `workerThinkingLevel` is skipped and an explicit `:<thinking>` suffix is rejected before changing state.
- `steer` *(optional)* — `"inject"` (default; mid-turn `@mention` joins the active turn as another prompt) or `"queue"` (waits for the active turn to finish).

Example `<agentDir>/pi-swarm.json`, where `claude` runs Claude Code through the [`claude-acp`](https://github.com/txdat/dev-stack/tree/main/plugins/claude-acp) bridge (its README covers the build and login), so a worker's model is `claude#haiku` or `claude#sonnet:high`:

```json
{
  "maxLiveWorkers": 8,
  "workerExtensions": "load",
  "workerThinkingLevel": "high",
  "acpAgents": {
    "claude": {
      "command": [
        "node",
        "$DEV_STACK/plugins/claude-acp/dist/claude-acp.js",
        "--plugin-dir",
        "$DEV_STACK/dist/dev"
      ],
      "thinkingConfigId": "effort",
      "steer": "inject"
    },
    "agy": {
      "command": [
        "agy",
        "acp",
        "--include-default-customizations=false",
        "--dangerously-skip-permissions"
      ],
      "systemPromptMode": "antigravity-meta",
      "thinkingConfigId": "thought_level",
      "steer": "inject"
    }
  }
}
```

## Development & Preview

- **Preview the overlay without LLM tokens:**
  ```sh
  npm run preview   # runs pi -e ./scripts/preview-extension.ts -> /swarm-preview
  ```
- **Build & test:** `src/` is the TypeScript source of truth (tests run directly against `src/` under Node 24 type-stripping); `npm run build` emits ESM JS into `dist/`, which `package.json` `pi.extensions` points to. Rebuild (`npm run build`) after editing `src/` before `pi install .`, `pi -e .`, or `/reload`.
- **Live ACP acceptance (spends quota, Linux):** `CLAUDE_ACP=/path/to/claude-acp.js npm run test:live` runs real `agy#` and `claude#` workers on their cheapest models; without `CLAUDE_ACP` the `claude` cases are skipped.
- **Host peer packages:** Pi packages are optional `peerDependencies` so they are never installed into root `node_modules` (where they would shadow the host's copy). The typecheck/test SDK lives in `devtools/node_modules` (`npm run devtools`; installed automatically by `build`, `typecheck`, and `test`).
- **Docs:** [AGENTS.md](AGENTS.md) · [Architecture Contract (`CT-1`..`CT-4`)](docs/architecture/0_pi-swarm-extension.html)
