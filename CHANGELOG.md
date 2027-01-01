# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Pi shows the sections newer than the installed version under "Extension Updates" after an update,
matching entries against `version` in `package.json`, so each release gets a `## [<version>]`
heading.

## [0.5.5] - 2027-01-01

### Changed

- **A worker's standalone `[done]` post ends its turn:** `post_message` now sets Pi's `terminate` hint for a non-coordinator, non-monitor worker's warning-free leading `[done]` post, so the turn settles straight into auto-park instead of paying for a closing "posted as #seq" model turn. A post with a warning keeps the next turn to fix it, and another tool call in the same batch still continues as before. `agy` 1.6.7 workers continue after `post_message` and call `swarm_wait` in the same turn for a final result, so this is a deliberate parity deviation.

### Fixed

- **Coordinator answers the user before parking:** the `swarm_wait` description now says parking ends the turn with no further turn, so any text to send belongs in the same message before the call and `alone` means no other tool call rather than no text; `COORDINATOR_GUIDELINES` says to reply to the user before ending a turn or parking and never to call `read_board` just to confirm an `add` or `post_message` whose result already carries `#seq`.

## [0.5.4] - 2026-12-30

### Added

- **`debug` config option (`boolean`, default `false`):** setting `"debug": true` in `<agentDir>/pi-swarm.json` (or SDK options) keeps the swarm session directory (`<agentDir>/swarm/<sessionId>/`) on disk after a `quit` shutdown instead of discarding it, while still stopping workers, releasing the owner claim, and clearing the TUI widget.

## [0.5.3] - 2026-12-30

### Added

- **Selective `workerExtensions` path list (`"none" | "load" | string[]`):** `<agentDir>/pi-swarm.json` now accepts an array of explicit extension paths for `workerExtensions`, loading only those extensions via `additionalExtensionPaths` with host-wide discovery disabled (`noExtensions: true`) so workers avoid pulling unused host tool schemas.
- **`showBanner` opt-in for the `/swarm` overlay:** the Sierpiński π banner is now hidden by default and enabled via `"showBanner": true` in `pi-swarm.json`.

### Changed

- **Brief-first initial worker prompt ordering:** initial worker briefs now place the shared brief text first and move the per-worker identity footer (`You are "<name>" (spawner: ..., workspace: ..., brief: #<seq>).`) to the end of the message so workers in `tasks` and `n` batches share a byte-identical prompt prefix; the transcript viewer detects both the new trailing identity line and legacy leading lines.

### Fixed

- Resolved audit pass 11 findings (F89, S4–S6) in runtime handling and updated live-test coverage for `agy#` and `claude#` ACP workers.

## [0.5.2] - 2026-12-28

### Added

- **Workers stop on non-retryable turn failures:** when a turn fails in a way the runtime has
  already given up retrying (Pi's `isRetryableAssistantError` verdict — out of quota or balance
  included), the worker is persisted `stopped` and its session closed instead of returning to
  `waiting` and flushing queued mentions into another failing turn, freeing its live slot. Its
  spawner is told once, including that switching its model keeps it stopped until mentioned; the
  next mention revives it and delivers the queued posts. Retryable failures (transient rate
  limits, capacity, overload) and prompts rejected before their turn starts keep the previous
  waiting-and-flush behavior, as do anything-mode and `from`-scoped parks, which survive the
  stop. For ACP workers the classifier runs on the synthesized assistant message, so it applies
  when the server surfaces a turn error (`stopReason: "error"`, a JSON-RPC prompt error, or a
  mid-turn process exit); an error reported as plain reply text — as `agy` 1.6.4 reports quota,
  ending the turn normally — still reaches the spawner as a normal result instead of stopping
  the worker.
- **Sierpinski π banner in the `/swarm` overlay:** the overlay draws the banner beside its
  header when the viewport is wide and tall enough, and the README gains the matching π icon.

### Changed

- **Mid-turn `steer: "inject"` replaces `steer: "cancel"` for ACP workers:** `AcpAgentProfile.steer`
  now accepts `"inject"` or `"queue"` and defaults to `"inject"` for both the built-in `agy`
  preset and configured agents that omit `steer` (`"cancel"` is removed and warns as an invalid
  value). A mid-turn `@mention` sends another `session/prompt` without `session/cancel`, letting
  running tool calls finish and keep their results in the transcript while the prompts settle as
  one turn with summed usage and a single final reply; if an ACP server refuses an added prompt,
  the active turn continues without losing any pre-inject reply and the mention is delivered after
  settlement.
- **Bundled skills, README, and ACP docs:** the `swarm`, `swarm-pane`, and `swarm-monitor`
  skills are tightened to the actions agents actually need, the README is rewritten around the
  current tool surface and configuration, and the architecture document's ACP sections are synced
  with the shipped profiles.

## [0.5.1] - 2026-12-27

### Added

- **Configurable ACP agent profiles (`<agent>#<model>[:<thinking>]`):** `<agentDir>/pi-swarm.json` accepts an optional `acpAgents` map of profiles (`command`, optional `systemPromptMode`: `"antigravity-meta"` or `"prepend"`, optional `thinkingConfigId`, optional `steer`: `"cancel"` or `"queue"`). Entries replace the built-in defaults whole-profile per agent, invalid entries warn and are ignored, and the built-in `agy` profile keeps working with no configuration. Each profile's command runs verbatim, `prepend` delivers the worker system prompt on the first wire prompt of a new session only, an optional thinking config drives explicit and default thinking levels, and usage records and assistant messages carry `provider: <agent>` and `api: "<agent>-acp"`.
- **Mid-turn cancel-and-reprompt steering for ACP workers:** a running ACP worker that receives a mid-turn `@mention` cancels its active turn with `session/cancel` and starts the next turn with the queued mentions, skipping partial or empty reply posts; burst mentions coalesce into one cancel, and a per-agent `steer: "queue"` opt-out lets the active turn finish first on both initial spawn and revival.

### Changed

- **ACP model references and guards:** model requests still validate strictly, while persisted `#`-bearing references always count as ACP for cross-runtime switch and fork guards even when their agent was removed from `acpAgents`; `fork` into or from ACP workers, ACP coordinators, and ACP monitors remain refused, and `swarm(models)` never lists ACP references.

### Fixed

- Invalid `acpAgents` commands reject whitespace-only entries, and a stopped ACP worker whose agent was removed is rejected on a Pi switch or an ACP fork instead of being mistaken for a Pi worker.

## [0.5.0] - 2026-12-26

### Added

- **Run a swarm worker on `agy` over ACP (`agy#<model>[:<thinking>]`):** writing a worker's `model` with the `agy#` prefix runs it on the user's `agy` CLI instead of a Pi session, keeping the prefix in `roster.json` for revival. Each turn's last reply text is posted automatically to its spawner (or the coordinator once the spawner is killed), unchanged and mentioning only that target, so a reply that names others wakes none of them; a turn with no reply text posts `worker "<name>" ended its turn without a reply` there; a failed turn is reported once; each turn records its usage with provider `agy` at zero cost. Saved transcripts, hibernation, revival, and `agy#`-to-`agy#` model switches keep working; `kill` awaits the process's exit before removing a workspace, while `shutdown` bounds each close by the remaining deadline, so it can return while a stubborn server is still exiting.
- **Explicit mentions on a board post:** `PostInput.mentions` and `WorkerRuntime.post` take an optional list that replaces the names parsed from the text.

### Changed

- **Unsupported `agy#` uses fail before anything changes:** `fork` into an `agy#` model or from an `agy#` worker, switching a worker between Pi and `agy#` (live or stopped), an `agy#` coordinator, and `agy#` monitors are refused, with no fallback to a Pi worker; `swarm(models)` never lists `agy#` references, with or without `all`.

## [0.4.9] - 2026-12-26

### Changed

- **A busy worker learns of new mentions mid-turn:** a post that mentions a `working` worker now sends it a one-line `[board]` notice after its current tool calls, as `agy` does, so it can `read_board` and change course instead of finishing outdated work first. The post itself stays queued and is still delivered when the worker settles if it was not read.

## [0.4.8] - 2026-12-25

### Changed

- **Parking costs no extra model turn:** a `swarm_wait` that parks now ends the turn itself (Pi's `terminate` hint) instead of paying for one more response that only says it is waiting. A wait that returns posts, or one called alongside other tools, continues as before.
- **The worker name rule is in the `swarm` tool schema:** `name` states the allowed characters and the 24-character limit, so a model need not learn it from a rejected `add`.

### Fixed

- **Git hashes are no longer read as mentions:** `@e715b2d` in a post drew an `unknown mention` warning; a hash that names no member is now plain text.

## [0.4.7] - 2026-12-23

### Added

- **Auto-hibernate idle `[done]` workers on `maxLiveWorkers` saturation:** when spawning or reviving hits `maxLiveWorkers`, `WorkerRuntime` LRU-hibernates idle `waiting` workers that have posted `[done]` (and have a `sessionFile`) to `stopped`, preserving their session history and park state for transparent revival on later mentions without manual `kill`.
- **Live worker activity (`active`) in `status`:** `WorkerRuntime` tracks in-memory `lastActivityAt` on session events, dispatches, and posts (zero disk I/O), and `status` renders an `active` elapsed-time column beside `lastPost` to distinguish active work from stalled workers.
- **Unaddressed worker post warning:** `post_message` warns non-monitor workers when a post has neither an `@mention` nor a leading `[done]` and does not wake their spawner.
- **Member-scoped `read_board` and `swarm_wait` filtering:** `read_board` adds `addressed_only: true` (bounded reverse tail / early-exit scan) and defaults worker tail reads to start after `spawnSeq`; `swarm_wait` adds `from: string[]` to wait on specific members without dropping unread mentions from others or widening into a global anything-mode park.

## [0.4.6] - 2026-12-21

### Fixed

- **Idle swarms with slow monitor ticks still go dormant:** `StallWatchdog` excludes monitor states from its idle signature (matching its `working` check), so a monitor whose tick runs across a tick boundary no longer resets the idle counter forever.
- **Out-of-order board reads advance past already-delivered mentions:** `BoardStore.advanceReadUntilMention` skips posts already recorded in `#delivered`, advancing `readSeq` and pruning delivered entries so a session reload never replays mentions the member already read.

### Changed

- **Coordinator wake dispatch is one path:** `flushCoordinatorWake` and `agent_settled` share one `sendCoordinatorWake` helper for cursor advancement, note expansion, and wake dispatch.

## [0.4.5] - 2026-12-21

### Fixed

- **A killed spawner keeps its helper's inherited workspace alive:** an `inherit` helper's workspace is recorded atomically with its add, and `kill` waits for in-flight roster writes before deciding a workspace can be removed, so a helper starting under a share/branch spawner is never left running in a deleted directory.
- **`swarm_wait` no longer repeats delivered or capped posts:** posts returned by a tail or `seqs` read above an older unread mention are remembered as delivered and skipped, a wait that finds nothing advances its cursor to the board head, and a capped wait's omission hint moves past the omitted posts instead of returning the same 25 every time.
- **An unbriefed worker still gets its brief on revival after a mention turn wrote a session file:** the pending brief is derived from `unbriefedSeq` whether or not the transcript exists.
- **`BoardStore.close()` is a real fence:** a post arriving after close starts is rejected, while posts accepted before it still flush before the handle closes, with no reopened handle or post-close append.
- **Board storage stays bounded for huge mention lists:** stored `mentions` keeps every live-routable token plus a bounded tail of unresolved tokens, while warnings and the receipt still use the full list.

### Changed

- **Spawn rollback is one path:** the three duplicated session-dispose/cleanup/roster rollback branches in `WorkerRuntime` share `#rollbackSpawn`, reducing duplicated guards while keeping the same cleanup outcomes.

## [0.4.4] - 2026-12-21

### Fixed

- **Audit pass 8 hardening:** board warnings, note stubs, echoed inputs, model suggestions, revival warnings, and kill output are bounded, so oversized names or lists cannot flood a result.
- **Spawn, revival, and model-switch races:** kill-safe checks now cover every spawn, revival, and switch await; a killed row stays immutable; a stopped worker's model switch waits for an in-flight revival; and a rejected thinking level restores the previous live model. A rejected brief keeps its unbriefed marker, a failed revival keeps an anything-mode park, and a reused name keeps its new `spawnSeq`.
- **Board waits:** `swarm_wait` with a `since` past the cursor delivers skipped unread mentions exactly once without duplication.
- **Shutdown and quit cleanup:** overlapping session starts and shutdowns close the stale session; a spawn outliving quit's deadline no longer recreates the swarm directory; board and roster writes are fenced after close; and an unacknowledged coordinator wake is rewound so reload redelivers it.
- **Workspaces and helpers:** killing a member or partially quitting reconciles helpers that inherit its workspace, and helpers reuse the spawner's share/branch resource-loader cache root.
- **Watchdog and monitors:** the watchdog timer is keyed to monitors and monitor turns no longer count as idle activity.
- **Authorization and batch adds:** killed, stopped, and unknown callers can no longer post, read, or wait, including an in-flight post whose commit races a kill; oversized `n` and `tasks` are rejected before name allocation; and a failed middle batch slot preserves the input brief order.

## [0.4.3] - 2026-12-20

### Fixed

- **A forked worker reuses the coordinator's cached history:** the coordinator and workers now declare one identical `swarm` tool, with the `/swarm`-only guard moved into the coordinator guidelines, so forking the coordinator no longer removes and redeclares the tool and re-bills the inherited prompt as uncached input.

### Changed

- **The npm package no longer ships `CHANGELOG.md`:** it is dropped from `files`, cutting the unpacked tarball from 331 kB to 289.5 kB; the changelog stays in the repository.
- **Cache stability is a documented design priority:** the architecture contract, auditing guide, and agent instructions now list prompt-cache stability alongside token saving.

## [0.4.2] - 2026-12-19

### Fixed

- **Vendor-qualified model ids resolve:** `swarm` `add` and `model` accept a model id such as `deepseek-ai/deepseek-v4.1-flash-1214:high` (served by provider `deploy`) as well as `provider/id`, with an optional `:<thinking>` suffix. The reference is resolved once, as Pi resolves it, and stored as the full `provider/id[:<thinking>]`, so `status` and `roster.json` show the provider and a later provider offering the same id cannot break a stopped worker's revival. An id several available providers offer is refused, listing each `provider/id`.

## [0.4.1] - 2026-12-17

### Changed

- **Board tools are active from the start:** `post_message`, `read_board`, and `swarm_wait` no longer toggle when a swarm starts or ends. Each toggle changed the request's tool list and dropped the provider's cached prompt prefix; the coordinator guidelines now ride in every session.

## [0.4.0] - 2026-12-16

### Changed

- **Requires Pi 1.10.0 or later:** pi-swarm is now built and tested against Pi 1.10.0.
- **Sessions that never start a swarm no longer pay for the coordinator instructions:** the ~220 tokens of swarm guidance now load only when swarm mode turns on, instead of on every turn.
- **Spawning workers no longer rescans the disk for each one:** a worker that loads no extensions (the default) reuses the cached resources, so a batch of 8 spawns makes 1 scan instead of 9.
- **The published package is smaller:** source maps are no longer shipped, cutting the unpacked size from 574 KB to 325 KB.

### Fixed

- **`swarm_wait` no longer skips past unread mentions:** a `since` ahead of the cursor marked mentions and notes as read even though they were never delivered.
- **A killed member can no longer add workers:** an `add` that was already running when its caller was killed, or that would exceed the depth limit, is now refused. Group `kill` and `model` also re-check the caller and target after each wait.
- **Waiting for any post survives a reload:** a reload during the coordinator's short wake delay, or while a worker was catching up on posts, dropped the buffered wake and the "wake on any post" mode.
- **Model lists are capped:** `swarm({ action: "models", all: true })` and the unknown-model error list at most 100 and 20 models, so a large registry no longer floods the context.
- **A reused worker name starts clean:** a new worker with a killed worker's name no longer inherits its last post, so `status` reports it correctly and the "ended without posting" notice reaches its spawner.
- **Forking mid-turn settles every open tool call:** a fork taken after one of several parallel tool calls had answered no longer leaves the others open.
- **Quitting during a monitor tick or a spawn leaves nothing behind:** a monitor tick no longer recreates the board after quit, a spawn overtaken by shutdown no longer opens a session, and a quit that arrives while the swarm is still opening now removes it and releases its lock.
- **Workspace cleanup is safer and finishes:** a workspace path that resolves outside the swarm directory through a symlink is refused, a kill waits for an in-flight revival before deleting its workspace, a kill during a spawn removes the workspace once instead of twice, workers a failed quit already cleaned are no longer revived, and a `share` worktree whose repository was replaced or forgot it is removed instead of staying pending forever.
- **Code examples no longer wake members:** a fence line such as ` ```ts ` inside a code block no longer ends the block, so `@mentions` in the example stay inert.
- **A corrupt transcript opens at once:** a saved session whose entries link in a cycle froze the `/swarm` transcript view for seconds; it is now reported unreadable immediately.

## [0.3.14] - 2026-12-16

### Fixed

- **Re-reading the board no longer repeats a long post's full text:** `read_board` delivered an addressed note in full every time it was read, so a member that had already received it in a wake got the same text again on each later read. It now delivers a note in full only while the post is still unread, and shows the short `read <path>` line after that.

## [0.3.13] - 2026-12-16

### Changed

- **A long post now reaches the member it is for in full:** a post over 2,000 chars is still kept in a note file behind a short `read <path>` line on the board, but the member it names with `@name`, or the spawner receiving a worker's `[done]` result, now gets the note's whole text in its wake, `swarm_wait`, or `read_board` result, so it no longer spends an extra `read` call. A note over 10,000 chars, or past 20,000 chars in one delivery, still arrives as the `read <path>` line, and `@all`, `@<prefix>`, and everyone else still see only that line.

### Fixed

- **Prompts and tool descriptions always state the current post limits:** they now take the numbers from the code instead of repeating them by hand, and the worker prompt no longer tells a worker to open a note that already arrived in full.

## [0.3.12] - 2026-12-16

### Fixed

- **A worker's compaction cost is now counted in the coordinator's totals:** compacting a worker's context makes a billed model call to write the summary, but only the workers' regular replies were forwarded to the coordinator's usage records, so every compaction understated what the swarm had spent. The usage of that summary call is now forwarded too, the same way a reply's usage is.

## [0.3.11] - 2026-12-14

### Fixed

- **pi-swarm now runs on the host Pi's own SDK, and starts faster:** `npm install` installed the Pi packages (declared as peers) into this package's `node_modules`, where they took precedence over the copies the host Pi provides. The extension then loaded a second, older SDK (1.8.0 on a 1.10.0 host), which added about 450 ms to Pi's startup and ran workers on different module instances than the host. The peers are now optional, so npm no longer installs them, and the SDK used for typecheck and tests moved to `devtools/node_modules`. With pi-swarm loaded, `pi --mode rpc` now starts in about 295 ms instead of 732 ms.

- **A failed board write no longer breaks the board for good:** when writing a batch of posts to `board.jsonl` failed after the bytes reached the file (a failed `fsync`, or a disk that filled mid-write), the posts were rejected but stayed on disk, and the next post reused their `seq`. The board then held a duplicate `seq` or a torn line in the middle, and the session could not be reopened. A failed batch is now cut back off the file before anything else is written, so the next post reuses its `seq` cleanly, and a write that returns short is continued rather than committed torn. If even that cut fails, the board refuses further posts for the rest of the session, which keeps the file loadable when the session is reopened.
- **A worker's `[done]` result reaches its spawner even without a mention:** a worker that posted its result without `@<spawner>` left a spawner parked with `swarm_wait` (mentions only) waiting forever on a result already on the board, with nothing to say why. A worker post (not a `monitor`/`monitor-N` one, whose posts are only alerts) that starts with `[done]` is now addressed to the worker's spawner, or to the coordinator once that spawner is killed, as a mention would be: it wakes a parked or running spawner once, with the post itself, and a `read_board` tail read no longer skips it unseen. Other unmentioned posts still wake no one, and the coordinator's own unaddressed `[done]` still only ends the run for the watchdog. ([#144](https://github.com/txdat/pi-swarm/issues/144))

## [0.3.10] - 2026-12-13

### Fixed

- **A worker that ends without posting no longer stalls its spawner silently:** a worker's reply reaches no one, so a worker that settled after its brief without ever calling `post_message` left its spawner parked on a result that never came, with nothing on the board to show why. The runtime now posts one notice for such a worker, `@<spawner> worker "<name>" ended its turn without posting a result …`, which wakes the spawner. It fires once per worker, never for a worker that parked itself with `swarm_wait` or for `monitor`/`monitor-N`. The worker system prompt now says replies reach no one and that results go on the board even when a brief asks for a final answer. ([#142](https://github.com/txdat/pi-swarm/issues/142))

## [0.3.9] - 2026-12-12

### Added

- **Per-worker thinking level:** any `model` given to `swarm` `add` or `model` may end in Pi's `:<thinking>` suffix (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`), e.g. `"provider/id:high"`, the same form `pi --model` takes. The worker keeps the suffix in its roster `model`, so it holds through revival and shows in `status`; it overrides `workerThinkingLevel` for that worker. As in Pi, the suffix counts only when the whole reference names no model, so ids that contain `:` resolve unchanged. A coordinator switch with a suffix sets the coordinator's thinking level through Pi. A `model` without a suffix behaves exactly as before.

## [0.3.8] - 2026-12-10

### Added

- **Mouse-wheel scrolling in `/swarm`:** in Pi's default fullscreen mode, the mouse wheel now scrolls the overlay's overview and an open worker transcript, the way it scrolls Pi's main chat. Scrolling a transcript up stops it following new output, and scrolling back to the bottom resumes it. The wheel over the overlay no longer scrolls Pi's chat behind it, and the compact widget above the editor leaves the wheel to Pi. In `regular` mode the terminal keeps its own scrollback and `↑`/`↓`/`PgUp`/`PgDn` still scroll.

## [0.3.7] - 2026-12-10

### Added

- **Worker transcript in `/swarm` (#135):** `↑`/`↓` now select a worker in the overlay (a `▸` cursor; `PgUp`/`PgDn` still scroll) and `Enter` opens its whole conversation, drawn with Pi's own message and tool-row components. It streams live while the worker runs and shows the saved session file once the worker is stopped or killed, keeps the last 200 messages, and expands tool rows on the key bound to `app.tools.expand`. `Esc` goes back, and a second `Esc` closes the overlay. The view is read-only: it never prompts, aborts, or changes a worker.

### Changed

- **Portable roster marks:** the overlay and widget state marks are now single-cell text glyphs (`◌` spawning, `●` working, `○` waiting, `■` stopped, `✗` killed) instead of emoji (`⚪`, `▶️`, `⏸️`, `🛑`, `❌`). Terminals that drop the emoji variation selector drew `▶️` as a narrow `▶`, which read as a selection pointer; a cell-backed glyph set can no longer be confused with one.

## [0.3.6] - 2026-12-09

### Changed

- **Long posts move to note files:** a post over 2,000 chars is no longer truncated. Its full text is saved to `<swarmDir>/notes/<seq>.md`, and the board shows `@<mentions> read <path>` (or `(no addressee) read <path>`). Mentions anywhere in the full text wake their targets once, and a leading `[done]` is kept. Members are told to open a note only when it mentions them. Spawn briefs are unchanged.
- **`swarm_wait` resumes from the read cursor:** `since` is now optional and defaults to the caller's read cursor, and an older `since` is raised to it, so `swarm_wait` never returns posts already read. Re-read with `read_board({ since })` or `read_board({ seqs })`.

### Fixed

- **Duplicate wakes (#136):** a mention a worker already read with `read_board` during its turn no longer starts an extra turn.
- **Skipped mentions:** a `read_board` that skips posts (newest-first or by `seqs`) or a `swarm_wait` with a later `since` no longer moves the read cursor past an unread mention, so that mention is still delivered.
- **Reset boards:** a saved read cursor above the board's head (after a corrupt board was reset) is capped on open, so new posts still wake members.

## [0.3.5] - 2026-12-08

### Changed

- **Coordinator waiting guidance:** the coordinator's `swarm` guidelines, the `swarm_wait` description, and the `swarm` skill now say to wait for workers by ending the turn (a new turn starts when a post mentions the coordinator) and never to poll with `sleep` or repeated `read_board`, since wakes are held while a turn runs.

## [0.3.4] - 2026-12-07

Audit backlog pass 1 (#132).

### Fixed

- **Wake delivery:** a park delivers every matching post since its park point, and posts made during a `mentions_only: false` wake turn follow in another turn instead of being skipped (F1); a member's own post no longer wakes it (F3); wakes are capped at 25 posts with an omission notice (F8); the `swarm_wait` omission hint names only a reachable path (F21).
- **Token caps:** `read_board` returns at most 100 posts and clamps every rendered body (F7); the status title is capped at 120 chars and the table at 40 rows (F20).
- **Authorization and roster:** inactive callers cannot `add`/`kill`/`model` (F4); a killed name is not reused until its helpers are killed too, stopped ones included (F5); `kill` names every helper it leaves behind, running or stopped (F9); a killed row no longer shadows a group kill (F10).
- **Runtime:** one process owns a swarm directory (F2); a rejected spawn brief stays unread (F11), and a worker marked as never having accepted it revives with a fresh session and the brief, while a crash before the mark is written makes revival refuse instead (F11, F12); revival requires the session file, workspace record, and workspace directory (F12, F13, F18); `shutdown` fences spawns (F14) and drains wakes (F28); a model switch no longer aborts a racing wake (F15); board tools stay off when only killed members remain (F29).
- **Workspaces:** records are persisted before the workspace is created (after it when the target directory already existed) and interrupted spawns are reclaimed (F6), and a name stays taken until its spawn settles, so a re-add cannot lose its workspace to the spawn it replaced; `share` cleanup works after its repository is gone (F16); containment follows symlinks (F17); `kill` persists the removal intent before removing, and `quit` persists a removal that failed (F19).

### Changed

- The coordinator's `swarm` description says to call it only for a requested or active swarm (F22).
- `ModelRuntime` is created on first use (F23); workers load no prompt templates or themes (F26); dead code removed (F27).
- `read_board` now rejects a `limit` above 100 or more than 100 `seqs` instead of accepting them.
- When two mentions compete for the last free worker slot, either worker may be revived; mention order no longer decides.

## [0.3.3] - 2026-12-07

### Added

- **Dirty parent tree warning on `share`/`branch` spawn:** `WorkspaceManager.prepareWithWarnings` checks `git status --porcelain` on the parent tree and surfaces a concise warning in `briefWarnings` when uncommitted changes exist (since isolated workspaces start from committed `HEAD` only).

### Fixed

- **Helper `share` cleanup after spawner kill:** resolves the owning repository's main root via `git rev-parse --path-format=absolute --git-common-dir` for `share` records while still checking out the spawner's exact `HEAD` SHA, preventing permanent `cleanup_pending` and leaked worktree registrations when a `share` spawner is killed before its helper.
- **Stale worktree pruning on manual deletion & `quit`:** `WorkspaceManager.cleanup` now falls back to `git worktree prune` and reports `cleaned` when a `share` worktree directory is already gone, and `SwarmSession.discard()` still cleans/prunes managed `share` records on `ENOENT` before removing `<swarmDir>`.
- **`branch` clone `origin` parity:** copies the parent repository's upstream `origin` URL onto `branch` clones (or removes `origin` when the parent has none) instead of leaving `origin` pointing at the coordinator's local filesystem path.
- **Watchdog monitor revival & dormancy edge cases:** revives `stopped` monitors after `/reload` when a watchdog tick fires, ignores monitor posts while `dormant`, re-checks watchdog state between monitor wakes in `#wakeMonitors`, and treats a `working` monitor as active so long monitor turns do not trigger `dormant("idle")`.

## [0.3.2] - 2026-12-07

### Added

- **Lean worker settings (`pi-swarm.json`):** added `workerSkills` (`"none" | "inherit"`, default `"none"` — still providing bundled `swarm-monitor` to `monitor`/`monitor-N`), `workerContextFiles` (`"none" | "inherit"`, default `"none"`), and optional `workerThinkingLevel` (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh"`), cutting ~4.9k default system-prompt tokens per worker.
- **Platform-aware worker tool allowlist:** pins workers to `read`, resolved `bash`/`powershell`, `edit`, `write`, and the 4 swarm tools when `workerExtensions === "none"`.
- **`read_board` paging cursor (`cursor: M`):** returns `head: N | cursor: M` whenever posts are returned so paginated reads never skip middle posts; updated `skills/swarm-monitor/SKILL.md`.
- **Status table lineage (`from`):** restored `<spawner>(d<depth>)` lineage in `swarm({ action: "status" })` and `read_board({ status: true })`.
- **Safe `killed` name reuse:** `swarm(add)` can now reuse a `killed` worker name once its workspace cleanup has completed (still rejecting names with `cleanupPending: true`).

### Changed

- **Group-committed board writes & global `ModelRuntime` cache:** `BoardStore` coalesces concurrent queued appends into a single `write` + `sync` per batch, and `WorkerRuntime` caches the default `ModelRuntime` per `agentDir` on `globalThis`.
- **Shared static scan across `share`/`branch` worktrees:** `ResourceLoaderCache` keys by `repoRoot` when `workerSkills` and `workerContextFiles` are `"none"`; batch `swarm(add)` output omits repeated identical workspace paths.
- **Board & wake burst caps:** enforced `MAX_POST_CHARS = 2000` on `post_message` (with `...[truncated]` marker and warning; `swarm(add)` briefs exempt) and `MAX_WAIT_POSTS = 25` on `swarm_wait` and wake/restore/revival paths (with an omitted-posts notice).
- **Thinner runtime & prompt surface:** removed `SwarmSession`'s 9 pass-through wrappers (exposing `session.actions`), `WorkerRuntime.read`/`wait`, and unused `RosterStore.killedCount()`; unified `<prefix>-<digits>` matching (`matchesNumberedGroup`); trimmed redundant worker system-prompt and tool-description prose.

### Fixed

- **Torn-tail & trailing-newline recovery on `board.jsonl`:** truncates a corrupt/partial final line (salvaging a valid leading JSON object if merged) and normalizes missing trailing `\n` on load instead of moving the entire board to `.bak` and resetting `#nextSeq` to `1`.
- **First `post_message` on a fresh swarm:** creates `<swarmDir>` (`mkdir -p`) before lazily opening `board.jsonl`, preventing `ENOENT` when posting before the first roster write.
- **Markdown/punctuation `@mention` addressing:** matches `**@w1**`, `(@w1)`, `"@w1"`, `'@w1'`, and `[@w1]` while still blocking emails (`foo@bar`), escaped `\@`, and code spans.
- **`readSeq` persistence & legacy reload safety:** persists `readSeq` (including for `coordinator`) on shutdown, advances coordinator `readSeq` on `swarm_wake`, trusts `Math.max(parkedOn, readSeq)` on restore, and falls back to `board.head()` for legacy rosters without `readSeq` to avoid replay storms.
- **Spawn orphan cleanup & `maxLiveWorkers` race:** cleans up live session, workspace, and roster if posting the brief or updating the roster fails during spawn, and reserves worker slots in `#reserved` so concurrent `swarm(add)` calls cannot exceed `maxLiveWorkers`.
- **Cancelled switch safety & bounded shutdown:** removed premature teardown in `session_before_switch` (relying on `session_shutdown`), preserved coordinator `mentions_only: false` parks across wakes, prevented `readSeq` advance when `prompt()` fails before `preflightResult`, and bounded `#settleHandlers()` with `shutdownTimeoutMs`.

## [0.3.1] - 2026-12-06

### Added

- **Worker token/cost reporting via `pi.appendUsage`:** records `subagent` usage for every assistant step in worker `agent_end` events when running on Pi 1.8.0+ (guarded when absent).
- **Tool `promptGuidelines` for coordinator `swarm`:** moved coordinator guidance onto the tool definition so restored swarms retain guidance without an extra `before_agent_start` message.

### Changed

- **Minimum Pi version updated to 1.8.0+:** refreshed `package-lock.json` and docs to Pi 1.8.0 (keeping `peerDependencies` as `"*"`).
- **Consolidated `DefaultResourceLoader` overrides:** replaced custom `StaticResourceLoader`/`WorkerResourceLoader` wrappers with `DefaultResourceLoader` `*Override` options backed by `ResourceLoaderCache`; unified `#<seq> <member>: <text>` formatting (`formatPostLine`), removed unused `BoardStore.readBoard()`, and deduplicated `detail()`/`exists()`.

### Fixed

- **Partial batch `swarm(add)` reporting:** returns surviving `members`, `failed` entries, and unattempted `skipped` names instead of throwing and hiding live workers when a batch fails mid-way (still throws when all attempted workers fail).
- **Clamped `swarm_wait(since)`:** clamps `since` to `board.head()` with a note so a future `since` never silences an `anything`-park or monitor.
- **Overlay `r` keybind on Kitty/`modifyOtherKeys` terminals:** switched `SwarmPanel.handleInput` from `data === "r"` to `matchesKey(data, "r")`.
- **Bounded `#revivals` cleanup:** prunes settled revivals once all trigger/witness warnings are collected.

### Removed

- **`SwarmExtensionOptions.watchdog.intervalMs`:** removed the duplicate nested option in favor of the top-level `watchdogIntervalMs` field.

## [0.3.0] - 2026-12-06

### Added

- **Numbered group addressing & kill (`@<prefix>`, `kill({ name: "<prefix>" })`):** pools spawned via `n` or `tasks` (`<prefix>-1..k`) can now be addressed as a unit with `@<prefix>` and killed together with `swarm({ action: "kill", name: "<prefix>" })` (respecting helper authorization).
- **Bundled coordinator skill (`skills/swarm/SKILL.md`):** ships `agy`-parity coordination protocol alongside `swarm-pane` and `swarm-monitor` (with coordinator-only `swarm`/`swarm-pane` skills excluded from worker prompts and `swarm-monitor` included only for `monitor`/`monitor-N`).
- **Real coordinator state & workspace paths in status:** `swarm({ action: "status" })` and `read_board({ status: true })` now report the coordinator's real in-memory `working`/`waiting` state and each member's `workspace` (`mode:path`).
- **Coordinator wake coalescing (~150 ms):** buffers rapid sibling wakes into a single coordinator `followUp` turn and holds wakes while the coordinator is actively working until `agent_settled`.

### Changed

- **Thinnest flat architecture (~4,900 LOC / 15 files, down from ~7,000 LOC / 29 files):**
  - **Flat board & unified wake router (`BoardStore`):** removed `channels` and the duplicate `onPost` observer; `BoardStore` routes wakes to both parked and live `working`/`waiting` members in one pass, and `read_board` returns `head: N` (default limits 50 for `since`, 20 for tail).
  - **Zero per-turn `roster.json` I/O:** live turn states (`spawning`, `working`, `waiting`) stay in memory; `roster.json` writes only on durable membership mutations (`add`, `kill`, `model`, `title`, `sessionFile`, `workspaceRecord`, `shutdown`).
  - **Compact text tool outputs:** `post_message`, `read_board`, `swarm_wait`, and `swarm` actions return concise plain text (with `HH:MM` timestamps in `status`) instead of verbose repeated-key JSON.
  - **100% static worker system prompt:** moved dynamic worker identity (`name`, `spawner`, `workspace`) to the top of the initial brief message so every worker on the same `(cwd, agentDir)` shares a byte-identical system-prompt prefix for maximum LLM prompt-cache hits.
  - **Auto-park on `agent_settled`:** both workers and the coordinator auto-park (`mentions_only: true`) when settling idle, eliminating mandatory trailing `swarm_wait` turns while preserving `parkedMode` across reload.
  - **Lean defaults & surface:** `workerExtensions` simplified to `"none" | "load"` (default `"none"`); removed `role: "monitor"` parameter (monitors are matched by name `/^monitor(-\d+)?$/`); removed `idleTimeoutMs` auto-suspension; watchdog interval defaults to `180_000 ms` (3 minutes); `SwarmPanel` compact widget & `/swarm` overlay are 100% reactive with 0 polling timers.
  - **`swarm(model)` parity:** omitted `model` defaults to caller's model; supports switching `stopped` workers (persisted for next revival).
  - **`swarm(add)` parity:** requires non-empty `brief`, advances the new worker's `readSeq` to `briefSeq`, and dispatches `#<briefSeq> <caller>: <brief>`.

### Fixed

- **Helper workspace inheritance:** helpers spawned by a worker in `share` or `branch` now inherit (or branch from) their spawner's workspace path instead of `coordinatorCwd`.
- **Watchdog `[done]` dormancy:** triggers only on a coordinator post starting with `[done]` and carrying no `@mentions` (`/^\[done\](?:\s|$)/`), preventing briefs that mention `"[done]"` from disabling monitoring on turn 1; resuming from `dormant("no-members")` skips waking monitors when no live non-monitor workers exist.
- **Revival & spawn kill-safety:** `kill` during `revive` disposes the reopened session and never resurrects a killed worker; spawn-window catch (`post.seq !== receipt.seq`) captures mentions arriving right after `briefSeq` during `roster.update`.
- **Tracked error recovery:** rejected `prompt()` `failWorker` recoveries and wake flushes are tracked in `handlers` and drained by `shutdown()`.
- **Overlay initial render:** opening `/swarm` or `alt+s` triggers an immediate refresh so posts and `plan.json` populate without pressing `r`.

## [0.2.5] - 2026-12-05

### Added

- **The coordinator reads every board channel:** as a monitor and `agy`'s coordinator already do, it now
  sees posts on a channel it was never assigned — in `read_board`, the recent tail, `swarm_wait`, the
  park dispatch, and the `/swarm` feed — and a worker that posts `@coordinator` on its own channel is
  no longer reported as undelivered. Its roster row keeps `channels: ["main"]`, because reach is
  decided by role, not by a channel list.
- **Both status tables report one row:** `read_board({ status: true })` and
  `swarm({ action: "status" })` now read one `memberTable` projection, so neither can carry a state,
  a park, a park mode, or a counter the other lacks, and each row adds the member's `spawner` and
  `depth` to its role, state, model, channels, park and counters.
- **A killed member's stuck workspace is retried at swarm open:** a `kill` that cannot remove a
  managed workspace records `cleanupPending: true`, and opening the swarm now retries that removal and
  then clears only that flag, instead of leaving the directory and its Git worktree registration on
  disk for the life of the session directory.

### Changed

- **`read_board` hands back less:** its default window is 10 posts instead of 20, a `seqs` read
  binary-searches the monotonic `seq` instead of filtering the whole board, and `read_board` and
  `swarm_wait` project each post to the four fields they use — `seq`, member, channel and text — never
  the stored timestamp or mention list. The tool description and a worker's role block state the
  window, the `since` cursor, and that a post a wake already showed needs no second read.
- **Static resource discovery is shared between workers:** one base loader per `(cwd, agentDir)` scans
  context files, skills, prompts and themes once and sorts them, so workers that load extensions no
  longer re-scan the static files per spawn, and the extension allowlist is deduped by first
  occurrence. A prompt is composed static layer, then extension layer, then role block, and the role
  block states the shared swarm rules before the member's own identity lines.
- **A quit removes the swarm session directory:** a clean quit prunes the managed workspaces its
  roster still records — skipping a path already gone — and then removes
  `<agentDir>/swarm/<session id>`, so the next Pi start begins a new swarm. `reload`, `new`, `resume`
  and `fork` keep the directory for the next `session_start` in the same process, and a failed
  removal is swallowed: a directory left behind is one a later quit removes.
- **`roster.json` no longer mirrors a live member's park:** the board owns each member's live park and
  post counters alone, so parking, a hand-over, a model switch, a failed turn and a revival cost no
  roster write, and `roster.json` records a park point only on a `stopped` row, written by an idle
  suspension or a graceful shutdown. A row that `session_start` heals after a crash carries none, so
  the restore re-parks its member at the head it may see instead of re-delivering a mention an
  earlier park already consumed.

### Fixed

- **A failed spawn keeps an unremovable workspace recorded:** when a spawn fails after preparing a
  managed workspace and its rollback cannot remove it, the roster row now survives as a killed member
  carrying `cleanupPending: true` — the pair a `kill` writes — so the open-time retry and a quit can
  still prune it. The row used to be dropped, which left its Git registration behind for every later
  quit.

### Note

- No behavior change from splitting `WorkerRuntime` into modules over one `RuntimeCore`: the class
  keeps its public API, and the moved bodies are unchanged.

## [0.2.4] - 2026-12-05

### Note

- No runtime change: the board's unit tests now close the `BoardStore` instances they open, in the
  fixture's `cleanup()` hook, so the suite no longer reports Node's DEP0137 "closing file descriptor
  … on garbage collection" warnings.

## [0.2.3] - 2026-12-05

### Added

- **`workerExtensions` takes an allowlist:** the setting (in `<agentDir>/pi-swarm.json` and in
  `SwarmExtensionOptions`) now accepts `"load"`, `"none"`, or an array of extension paths. An array
  maps to `noExtensions: true` plus `additionalExtensionPaths`, so a worker skips host-wide extension
  discovery while still loading exactly the files it names — previously `"load"` re-evaluated every
  host extension through jiti on each spawn, and `"none"` also dropped a globally registered
  extension a worker needs. Entries are validated as non-empty strings, a leading `~/` is expanded,
  and an unusable value keeps the default with one warning.
- **`idleTimeoutMs` suspends a long-idle worker:** a worker that stays `waiting` past the timeout has
  its session disposed, its row moved to `stopped` (freeing its live-worker slot), and its
  conversation kept on disk; the next `@mention` revives it with that conversation through the
  existing revival path. A non-negative integer in milliseconds, default never, where `0` also means
  never. Nothing is suspended while dispatching, streaming, recovering a failed turn, holding a
  queued wake, or as a monitor, and `kill` and shutdown are unaffected.

### Changed

- **Board reads no longer cost the whole board:** `recentPosts()` and a tail `readBoard()` walk the
  posts backwards and stop once they have `limit` visible ones, and a `since` window or `wait()` starts
  from a binary search over the monotonic `seq`. Every 1 s overlay refresh used to filter the entire
  board; results, visibility, mention matching, and the `readSeq` update are unchanged.
- **The `/swarm` overlay stops re-parsing session files:** a live member's transcript comes from its
  in-memory session (no file opened at all), a stopped member's from an async bounded tail read
  instead of a synchronous whole-file parse, and `plan.json` is re-read only when its
  `mtimeMs:size` moves. A streaming worker's tick used to pay a full JSONL parse per second.
- **Fewer durable writes per spawn:** the board now owns each member's `readSeq` and `lastPostSeq`, so
  a post and a read cost no `roster.json` write and `fsync`; `BoardStore` keeps one append handle
  instead of opening and closing one per post, and `RosterStore` creates `<swarmDir>` only when an
  open proves it missing. A spawn commits 3 durable writes instead of 5.
- **A batch's workers spawn concurrently:** `swarm(add)` with `n` or `tasks` runs its names through a
  pool of 4 spawns, so Git workspace creation and resource-loader reloads overlap instead of
  multiplying by the batch size. Results keep the input order, briefs are posted exactly once in that
  order, a failed name still rolls back only itself, and the batch-wide live-worker cap is checked
  before the first workspace exists.
- **Architecture document:** `CT-1` now states that the board is the sole owner of a member's
  `readSeq`/`lastPostSeq`, how its reads are bounded, and the ascending-`seq` load rule; `CT-2` adds
  batch concurrency and brief order, the kill inside a spawn window, tracked session event handlers,
  and the idle suspension; `CT-4`/`DC-4` state `workerExtensions`' three forms, `idleTimeoutMs`, the
  overlay's two transcript sources and its `plan.json` gate, and handler draining on shutdown; each
  `DC` names the tests that pin its share. `AGENTS.md` and `README.md` follow.

### Fixed

- **A member killed while it was spawning is no longer resurrected:** a `kill` that landed between the
  spawn's session creation and its `working` row used to be overwritten by that row, leaving a
  "live" member with a disposed session and a leaked Git worktree. The spawn now re-reads the row it
  owns at three points and, when the member is gone, disposes the session exactly once, cleans the
  workspace `kill` could not reach, and rejects with `worker "<name>" was killed while starting`.
- **A board whose `seq`s do not ascend is rejected at open:** `board.jsonl` is now validated on load,
  naming the line and the offending `seq`, instead of letting the next append reuse a `seq` and lose a
  parked member's wake. The existing load-error path moves the file to `board.jsonl.bak`, reports it
  once, and starts an empty board.
- **A session event handler's writes are waited for and its failure is reported:** the handler started
  by a session event ran detached, so a failed row write inside a settle escaped as an unhandled
  rejection — a host-process exit — and `dispose()` returned while that write was still in flight.
  `dispose()` and `shutdown()` now drain in-flight handlers (shutdown before it marks surviving members
  `stopped`), and a failed handler is reported to the member's spawner instead of escaping.

### Note

- A `roster.json` written by this version is rejected by the previous version's parser (which
  quarantines it to `.bak` and starts from an empty roster), so downgrading restores no live rows.

## [0.2.2] - 2026-12-04

### Changed

- **The `/swarm` roster row now carries each member's model:** the row reads `cursor · state mark ·
  name · model · state`, then the plan's summary, so a worker's model is visible in the pane instead
  of only through `swarm(status)`. The model column takes the widest ref and shows `-` for a member
  the host never reported one for. A ref past 34 columns is elided in its middle (`head…tail`), not
  at its tail: a ref's provider leads it while the version, date, or variant that distinguishes two
  sibling models trails it, so a tail cut would print the same text for both.

## [0.2.1] - 2026-12-04

### Fixed

- **A mention now reaches a live member that holds no park:** a worker that ended its turn without
  calling `swarm_wait` stayed `waiting` with no park subscription, so a later `@name` mention reached
  nobody while its receipt looked successful. The session's post observer now hands a post to every
  live member it names through `WorkerRuntime.wake`, the path a parked member already used: an idle
  worker starts a turn with the post, a member mid-turn receives it once its turn settles, and a
  monitor that ended its tick is reachable again — each exactly once, since the board's park dispatch
  and the observer share one per-member delivered-`seq` mark. A delivered post is recorded as that
  member's own read, so `read_board({ status: true })` and `swarm(status)` no longer leave a
  coordinator polling `lastPostSeq` to tell whether the mention was taken.
- **Receipts no longer look successful for a mention that reached nobody:** a directed `@name`
  mention on a channel the member cannot see now returns a warning naming the member and the
  channel. A mention inside a member's spawn window, and a `stopped` member whose revival fails,
  stay silent in the receipt and are recorded as follow-ups.

### Changed

- **Architecture document (CT-1):** `post_message` and `read_board` now state the hand-over, its
  once-only relation to the park dispatch, and that a worker's or monitor's hand-over counts as its
  read; Delivery & Failure Semantics states the new receipt warning and the failed-turn carve-out;
  `DC-4` owns the post observer with its verification route; CT-4's flow and CT-1's sequence diagram
  show the observer leg and both warning paths.

## [0.2.0] - 2026-12-03

### Changed

- **Compact TUI:** the `/swarm` overlay is now one compact page — a header line with the title, live
  counts and newest `#seq`, the goal on one line, one aligned row per member, the last six board
  posts, a three-line transcript preview, and a footer keybar. It fills the terminal instead of
  floating over the transcript.
- **Transcript view:** `enter` on a selected worker opens its whole transcript, following the newest
  message until a scroll key takes over; `escape` returns to the overview and a second one closes
  the overlay.
- **Selection cursor and theme:** the overlay's cursor is the small triangle `▸` (`▶` is the working
  mark), and headings, the selected row, state marks, feed ids, and transcript roles are painted with
  the host theme, so the page reads with depth without borders or extra rows.
- **Preview command:** `npm run preview` mounts the overlay over fake data through
  `scripts/preview-extension.ts`, so the layout is checkable without a swarm or a model call.
- **State marks:** a member's row leads with a state mark reused from dev-stack's icon vocabulary
  (`▶️` working, `⏸️` waiting, `🛑` stopped, `❌` killed, `⚪` spawning), and it no longer carries the
  model or role, which `swarm(status)` reports.
- **Widget and status:** the compact widget is the single summary line, and the footer status shows
  the newest board post instead of repeating that summary.

## [0.1.0] - 2026-12-03

First release: the coordinator-and-workers swarm model, adapted from Antigravity's (`agy`) native
swarm to Pi's in-process SDK.

### Added

- **Swarm tools:** `swarm` with the `add`/`n`/`tasks`/`fork`/`channels`/`role`, `status`, `models`,
  `model`, `kill`, and `title` actions, plus bounded helper workers that survive their spawner's
  kill.
- **Shared message board:** durable append-only `board.jsonl` with monotonic `#seq`, `@mention` /
  `@all` / `@coordinator` routing, channels, `read_board` filtering, and zero-cost idle parking with
  reactive wakeups through the settle-and-prompt `swarm_wait`.
- **Workspace isolation:** `inherit`, a detached Git worktree (`share`), or an isolated local clone
  (`branch`), with an unborn-`HEAD` check and containment-checked cleanup on `kill`.
- **Conversation forking:** `fork` branches a worker from the coordinator's or another member's
  persisted session through `SessionManager.forkFrom`, settling a trailing unanswered tool call
  before the fork's first request.
- **Runtime model switching:** a coordinator switches any member's model with its history intact;
  a worker switches its own without losing its turn.
- **Reload durability:** board posts and roster persist across restarts, previously live workers
  return as `stopped` and revive on their next mention.
- **TUI overview:** the `/swarm` command with a compact live widget and an interactive overlay
  grouping the roster by `plan.json` outcome `threads`, plus the `swarm-pane` and `swarm-monitor`
  skills and a dormant/resume stall watchdog.
- **User config:** a `pi-swarm.json` under the Pi agent directory sets `maxLiveWorkers`,
  `workerExtensions`, `shutdownTimeoutMs`, and the watchdog interval, with a warning for a value it
  cannot take.
- **Release smoke test:** the built package is loaded by a real `pi` process on a fresh profile.

### Changed

- `src/` is the source of truth, built to `dist/` ESM by `tsc`; `pi.extensions` points at
  `./dist/extension/index.js`.
- Worker sessions run behind the `AsyncLocalStorage` spawn guard anchored on `globalThis`, so a
  worker in another `cwd` does not re-enter the package.
- `swarm(status)` omits killed members, and `read_board` status rows match `agy`'s live table.

### Fixed

- Worker revival honours `maxLiveWorkers`.
- The worker spawn guard is enforced in the package entry point.
- A reloaded `[done]` swarm's watchdog stays dormant.
- The TUI no longer mutates `readSeq` or shows a stale coordinator model and session file.
- `swarm(add)` with `tasks` combines the shared brief with each task.
