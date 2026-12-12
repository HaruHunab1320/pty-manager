# Changelog

All notable changes to `pty-manager` will be documented in this file.

## [1.12.4] - Unreleased

### Fixed
- Preserve question delivery for existing adapters. Keep unresolved blocking prompts and login requests from being discarded at a completion boundary.
- Keep the question pending when native input fails, bracketed paste is still open, or a delayed Enter has not been delivered. Preserve the raw completion payload across ordinary pager and menu input.

### Adapter compatibility
- Adapters that implement `parseTurnOutput` opt in to strict reply detection after a question. Adapters without it retain the 1.12.3 default: a generic response, explicit answer, or other nonblank output can complete a submitted turn at a confirmed boundary. That legacy path can still mistake footer redraws or input echoes for replies. Ordinary turns still complete with raw output.

## [1.12.3]

### Fixed
- The npm release made conversational questions distinct from completed turns and kept unanswered questions pending through completion hooks.

## [1.12.2]

### Fixed
- **ESM consumers crashed on spawn** — the ESM build (`dist/index.mjs`) referenced `__dirname`, which does not exist in ES modules, so `ensurePty()` threw `ReferenceError: __dirname is not defined`. The build now supplies filename/directory shims and a Node `createRequire` bridge for the external native `node-pty` dependency. The directory shim alone passed preflight but still failed during actual PTY spawn. CommonJS consumers were unaffected.

### Added
- `pnpm test:dist` checks that both built module formats run `ensurePty()` and receive output from a Node process spawned in a native PTY.

### Changed
- `pnpm test` runs once (`vitest run`) instead of watching; `pnpm test:watch` keeps the watcher.

## [1.12.1] - 2026-07-13

### Fixed
- **Large/multi-line messages never submitted in TUI CLIs** — `send()` now wraps multi-line or >200-char payloads in bracketed-paste framing (`ESC[200~ … ESC[201~`) and scales the trailing-Enter delay with payload size. Kernel PTY chunking split large writes into multiple fragments that ink-based CLIs (Claude Code) each registered as a *separate paste*; the Enter sent 50ms after the write landed between fragments, leaving the input sitting unsubmitted (observed live as `[Pasted text #1..#16]` stuck in the input box and the session `busy` forever). Short single-chunk messages were unaffected, which made the failure length-dependent and intermittent.

### Why
Orchestrators send real task payloads — a coding task embedding a multi-KB plan is normal, not exceptional. Bracketed paste makes delivery atomic regardless of how the kernel chunks the write.

## [1.12.0] - 2026-07-11

### Added
- **`task_complete` events now carry the turn output** — `PTYSession` emits `task_complete(output)` and `PTYManager`/`BunCompatiblePTYManager` re-emit `task_complete(handle, output)`, where `output` is the session's output buffer captured immediately before it is cleared for the next turn. All four completion paths pass it (adapter fast-path, debounced idle detection, stall classification→ready, hook-driven completion), and the worker IPC protocol relays it in the Bun path.

### Why
Every completion path clears `outputBuffer` *before* emitting `task_complete` (deliberately — stale text must not re-trigger detection). But that made the event useless for reading the turn's output: any consumer calling `getOutputBuffer()` in its `task_complete` handler always got an empty string. parallax's runtime-local did exactly this, so agent turns arrived with no output, no summary, and no confidence signal despite the agent doing real work. The event payload is now the contract for turn output; `getOutputBuffer()` remains next-turn-scoped.

Backward compatible: existing listeners that ignore the argument keep working.

## [1.11.1] - 2026-05-26

### Changed
- Repository extracted from the parallax monorepo into its own standalone repo at `github.com/HaruHunab1320/pty-manager`. Package metadata (`repository`, `homepage`, `bugs`) updated accordingly. No source code changes.

## [1.11.0] - 2026-04-07

### Added
- **`PTYSession.isLoading()`** — public method that wraps `adapter.detectLoading?.(outputBuffer)` so consumers outside the PTY layer can consult the adapter's "is the agent busy right now" signal without reimplementing heuristics over raw terminal output. Returns `false` if the adapter does not implement `detectLoading`.
- **`PTYManager.isSessionLoading(id)`** — convenience wrapper that forwards to the session's `isLoading()`. Returns `false` for unknown session ids.
- **`BunCompatiblePTYManager.isSessionLoading(id)`** — async counterpart that round-trips to the worker process via a new `isSessionLoading` IPC command. Returns `false` for unknown sessions, adapters without `detectLoading`, or IPC errors.

### Why
Higher-level orchestrators (e.g. milady's swarm idle watchdog) track session activity by diffing the last N lines of terminal output. TUIs like Codex redraw their status row (`Working (Xs • esc to interrupt)`) in place via cursor positioning, so consecutive ANSI-stripped tails can collapse to identical text even while the model is actively reasoning for minutes. When the diff fails, the watchdog falsely classifies the session as idle and nudges it with an LLM-generated message — which the agent then receives as user input mid-turn.

Adapters already implement `detectLoading()` (it runs against the full output buffer, not a tail, and uses adapter-specific patterns like `esc to interrupt`, `Booting MCP server`, `Searching the web` for Codex). This release exposes that signal as the source of truth for "is the agent processing" so orchestrators can trust the adapter instead of reinventing heuristics.

## [1.10.2] - 2026-03-30

### Fixed
- **Blocking prompt debounce** — added 250ms time-based debounce for `blocking_prompt` event emissions. Spinner fragments produce slightly different hashes on each animation frame, bypassing the hash-based dedup and flooding consumers with events. The debounce suppresses rapid re-emissions within the window while still allowing genuinely new prompts through. The debounce timestamp is reset on all state transitions (ready, task_complete, auto-response, hook events).

## [1.10.1] - 2026-03-23

### Fixed
- **writeRaw and resize fire-and-forget** — `writeRaw` and `resize` no longer await IPC ACKs from the worker. Overlapping calls for the same session (e.g. UI input while orchestrator delivers a task, or rapid resize events) collided on the pending Map key (`writeRaw:${id}`), silently overwriting the first entry and causing 30s timeout errors. Both operations are now fire-and-forget since writing bytes to a PTY and resizing don't need round-trip confirmation.

## [1.10.0] - 2026-03-10

### Changed
- **Adapter types extracted to `adapter-types` package** — `CLIAdapter`, `BaseCLIAdapter`, `AdapterRegistry`, `createAdapter`, and all adapter-related types (`SpawnConfig`, `ParsedOutput`, `LoginDetection`, `BlockingPromptDetection`, `AutoResponseRule`, `ToolRunningInfo`, `AdapterFactoryConfig`) are now sourced from the shared `adapter-types` package. All exports are re-exported from `pty-manager` for full backwards compatibility — no consumer changes required.

## [1.9.8] - 2026-03-09

### Added
- **`ensurePty()` runtime preflight** — lazy check called once before the first PTY spawn in `PTYSession.start()`. Finds prebuilt `pty.node` under `prebuilds/<platform>-<arch>/` (node-pty >=1.0), falls back to `build/Release/pty.node` from node-gyp. Fixes spawn-helper permissions that `bun install` can strip (causing `posix_spawnp failed` at runtime). Rebuilds via `node-gyp rebuild` with a 2-minute timeout as a last resort. Idempotent — subsequent calls are no-ops. Exported for direct usage by consumers.

## [1.9.7] - 2026-03-09

### Fixed
- **Blocking prompt flood after permission approval** — `notifyHookEvent('permission_approved')` no longer clears `_lastBlockingPromptHash`. The hash is preserved so TUI re-renders of the same prompt are deduped, preventing a wall of duplicate `blocking_prompt` events. The output buffer is still cleared to avoid stale text re-triggering detection.
- **Adapter auto-response re-detection loop** — after an adapter auto-responds to a blocking prompt, the hash is now preserved (previously cleared) so the same prompt re-rendered by the TUI doesn't fire again.

## [1.9.6] - 2026-03-07

### Added
- **Hook event notification** — new `notifyHookEvent(event)` method on `PTYSession` bridges external hook events (e.g. Claude Code HTTP hooks) into the session state machine. Supports `tool_running` (resets stall timer), `task_complete` (transitions to ready), and `permission_approved` (clears blocking prompt hash).
- **`notifyHookEvent` IPC command** — added to pty-worker and `BunCompatiblePTYManager` so hook events can be forwarded from the orchestrator through the Bun↔Node IPC bridge.

### Fixed
- **Blocking prompt deduplication with TUI re-renders** — prompt hash now normalizes whitespace, numbers, and length before comparison, preventing re-emission of the same blocking prompt when TUI cursor repositioning causes minor text differences.

## [1.9.5] - 2026-03-02

### Fixed
- **Worker `handleKill` ignores signal parameter** — `handleKill()` now accepts and forwards the `signal` field from the JSON-RPC kill command. When `signal` is `"SIGKILL"`, passes `{ force: true }` to `manager.stop()` so completed sessions are immediately killed instead of waiting for graceful SIGTERM shutdown. Prevents orphaned child processes when the orchestrator calls `stopSession(id, force=true)`.

## [1.9.4] - 2026-03-01

### Fixed
- **Blocking prompt re-detection loop** — `sendKeys()` now clears `outputBuffer` and `_lastBlockingPromptHash` before writing, matching the behavior of `send()` and internal auto-response. Prevents the coordinator from re-detecting the same blocking prompt after sending a key response.
- **Blocking prompt spam after session stop** — `processOutputBuffer()` now skips blocking prompt detection when session status is `stopping` or `stopped`, preventing a flood of `blocking_prompt` events between `stopSession()` and PTY process exit

## [1.9.2] - 2026-02-28

### Changed
- Added `cli_auth` to `LoginDetection.type` for CLI-native authentication prompts (for example Claude Code login-required flows).
- Added `cli_auth` to `AuthRequiredMethod`.
- Updated `PTYSession` auth mapping so `LoginDetection.type === "cli_auth"` emits `auth_required.method = "cli_auth"`.

## [1.9.1] - 2026-02-25

### Added
- `inheritProcessEnv` flag on `SpawnConfig` — when set to `false`, `process.env` is not spread into the spawned process environment, preventing credential leakage to child agents
- `PTYSession.buildSpawnEnv()` static method for testable env construction

## [1.9.0] - 2026-02-25

### Added
- `tool_running` event on `PTYSession` and `PTYManager` — emitted when the adapter detects an external tool is active (e.g. browser automation, bash, Node processes)
- `detectToolRunning()` optional method on `CLIAdapter` interface
- `ToolRunningInfo` type export (`toolName`, `description?`)
- Tool-running detection suppresses stall timer to avoid false positives
- `tool_running` forwarding through pty-worker IPC and `BunCompatiblePTYManager`

## [1.8.0] - 2026-02-25

### Fixed
- **BunCompatiblePTYManager adapter registration race** — `waitForReady()` now defers until `registerAdapters` ack is received, preventing use-before-ready bugs
- **Special key format mismatch** — added `PTYSession.normalizeKeyList()` to remap modifier aliases (`"control"` → `"ctrl"`, `"command"` → `"meta"`, `"option"` → `"alt"`) and join bare modifier + key (`["control", "c"]` → `["ctrl+c"]`)
- **Shell `detectReady()` false positives** — rewrote to use `getPromptPattern()` regex with `stripAnsi()`; bare `>` no longer matches as a prompt
- **Missing continuation prompt detection** — added `isContinuationPrompt()` for `quote>`, `dquote>`, `heredoc>`, `bquote>`, `cmdsubst>`, `pipe>`, `then>`, `else>`, `do>`, `loop>`

## [1.7.3] - 2026-02-25

### Added
- `writeRaw` command in pty-worker IPC protocol
- `writeRaw(id, data)` async method on `BunCompatiblePTYManager`
