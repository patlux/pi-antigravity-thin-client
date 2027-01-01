# Changelog

Fork releases of pi-antigravity-thin-client. Versions follow SemVer; entries come from the Markdown changesets in `.changeset/`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the release workflow. The upstream changelog of pi-antigravity-bridge is in [docs/upstream/CHANGELOG.md](docs/upstream/CHANGELOG.md).

## 0.9.0 - 2027-01-02

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- Show elapsed time, the active plan step, tool and diff counts and recent activity above the editor during long turns.
- Expand /agy status with current work, recovery and checkpoint information. Use /agy diagnostics to inspect recent connection timings and error categories without recording message content.
- Use /agy tasks to inspect running commands, scheduled work and the last 20 finished tasks, and open their local command logs without prompting Antigravity.
- Show a local summary after a cancellation or failed turn, including confirmed tool completions, diff counts, remaining background tasks and checkpoint status.

## 0.8.0 - 2027-01-02

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- Show the start and end of long shell output and open a bounded, local-only log viewer with /agy output <step> for truncated results.
- Show search terms, task IDs and actions, timer intervals and plan progress directly in tool cards.

### Fixed

- Highlight shell exit codes even when ACP reports the tool as completed, without changing its result or failing the whole turn.

## 0.7.1 - 2027-01-02

Upstream base: pi-antigravity-bridge 0.1.16.

### Fixed

- Forward PI_SESSION_ID, PI_SESSION_FILE (when persistent), and PI_PROVIDER into agy acp's environment so Antigravity's shell tool sees the active Pi session, strip inherited parent PI_* session variables, and replace the pooled agy acp process when Pi switches sessions (/new, /resume, /fork, or /agy sessions).
- Allow 60 seconds to reopen conversations, show progress, and preserve the checkpoint after a failed resume. Only a new user message retries the connection.

## 0.7.0 - 2026-12-30

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- Pi now detects Antigravity connection failures and notifies you when Google is reachable again. Queue a one-time follow-up with `/agy recover <message>` without replaying the interrupted prompt.

### Changed

- Leave Pi session naming to Pi by default instead of copying Antigravity's ACP session_info_update titles; set syncSessionTitle to true in antigravity.json or PI_AGY_SYNC_SESSION_TITLE=true to restore Antigravity title sync.
- Use Antigravity's native ACP steering (sending another session/prompt without session/cancel) when pressing Enter during a running turn, removing the deferred-message toast and yielding quiet background-waiting turns cleanly so steering matches standard Pi while keeping background tasks and subagents running.
- Lazy-load heavy ACP runtime, command, and model-discovery modules on first Antigravity use to cut Pi startup overhead

### Fixed

- Strip Antigravity's injected 503 high-traffic capacity warning banner from assistant message text outside fenced code blocks while keeping structured turn outcome errors intact.
- Reuse fresh disk model cache during startup refresh, serialize catalog probes across Pi processes, evict standalone probe launchers immediately, and run the idle-release timer only while agy processes are live.
- Strip Antigravity's injected Google RPC status error banners from assistant text outside fenced code blocks, classify opaque 404 NOT_FOUND backend failures with a clear message confirming the session stays intact, and fall back to a trailing status banner when SQLite error details are unavailable.

## 0.6.0 - 2026-12-01

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- Pin previously answered questions and answers directly above the active dialog during multi-question ask_question prompts, and clear the widget once the form completes.

### Fixed

- Fold companion _other / __other text fields into multi-select ask_question menus so answering no longer triggers a second "Other" prompt, strip agy's generic question-count prefix, and display each asked question and answer in Pi's question tool card.

## 0.5.0 - 2026-12-01

Upstream base: pi-antigravity-bridge 0.1.16.

### Changed

- Align the thin-client policy and documentation with Google's updated Antigravity Terms of Service and FAQ (1 December 2026): allow headless runs (`pi -p`, RPC, subagents, workflows) and programmatic prompts from `/goal` and extensions while keeping `agy-tools` pinned and refusing Pi tool/MCP/skill/`AGENTS.md` bridges, SQLite writes, conversation replay, stateless auxiliary inference requests, and empty continuations.

## 0.4.0 - 2026-11-30

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- Stop the agy process of a Pi session after 30 quiet minutes (`idleReleaseMinutes`, `PI_AGY_IDLE_RELEASE_MINUTES`). The next prompt continues the conversation in a new process, which reads the current sign-ins of Antigravity's MCP servers instead of outdated ones that sign everyone out on servers with rotating refresh tokens.

### Fixed

- Continue conversations after idle release or a Pi restart under Bun by reading cleanly closed WAL SQLite conversation databases with mode=ro&immutable=1 when no -wal file exists, instead of failing with SQLITE_CANTOPEN and refusing to replay.
- Tell the user to start a fresh session with /new when Antigravity rejects a corrupted or malformed saved media item (400 INVALID_MEDIA), and anchor settled failed or stopped agy-tools turns that reached Antigravity so idle release and Pi restarts can resume the conversation.
- Keep agy's own agentMode from settings.json unless agyExecutionMode is explicitly configured or changed with /agy agent-mode.
- Pause the 15-minute prompt inactivity watchdog while Antigravity waits on active non-daemon background tasks, timers, subagents, or working swarm workers, and avoid duplicating in-turn autonomous cards under agy 1.5.20+.
- Mark unfinished background tasks and timers canceled when Antigravity records a system-wide force-cancellation or server-restart notice.
- Refuse a message from an extension or RPC whose text equals or starts with something you typed earlier that never became a message of its own (for example because another extension handled or rewrote that input). Before, the earlier typed input marked such a message as typed by you.
- Report an error when the agy path set as agyBin in antigravity.json or as PI_AGY_BIN is not an executable file. Before, the package silently started another agy from PATH or a standard location instead.
- Warn at session start and in /agy status when antigravity.json is not valid JSON, instead of silently using the defaults (for example sandbox off). /agy agent-mode no longer overwrites such a file and its other settings; it changes the mode for the session and says that it was not saved.
- Declare Node.js 22.19 as the minimum in package.json, README and CONTRIBUTING. The declared 22.5 never worked: the extension needs node:sqlite without a flag (Node.js 22.13 or newer), and Pi 1.6 itself needs 22.19.

## 0.3.1 - 2026-11-27

Upstream base: pi-antigravity-bridge 0.1.16.

### Fixed

- Stopping an Antigravity turn after it had already run tools no longer breaks the conversation: the next prompt continues on the same agy session instead of failing with the replay refusal.

## 0.3.0 - 2026-11-27

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- Native Antigravity `swarm` visibility: the background widget now reads `.system_generated/swarm/members.json` read-only to display active, parked, and recently finished swarm workers (deduplicated against subagents), and mirror tool cards render `swarm`, `post_message`, `read_board`, `swarm_wait`, and `update_steps` with concise summaries.
- Complete ACP `elicitation/create` (plus v1 `session/elicitation` and `_session/elicitation`) form support: titled `oneOf` choices, `array` multi-select with `minItems`/`maxItems`, optional `<id>__other` / `<id>_other` free-text companion folding, skippable optional fields, and `ask_question` field titles.
- Support for Antigravity's `auto` execution mode in configuration and `/agy agent-mode` (falling back to `default` with a warning when a session does not advertise `auto`), plus `current_mode_update` synchronization and a version hint in `/agy status` when `agy` is older than `1.5.1`.
- Per-model `thought_level` discovery via zero-quota `session/set_config_option` probing during catalog refresh, along with grouped `configOptions` and category-based option matching.
- Read-only SQLite turn outcome inspection (`step_type = 17`) on `end_turn` and `refusal` to surface silent upstream failures — quota exhaustion with reset timestamps/delays, `INVALID_THINKING_SIGNATURE`, 403 `VALIDATION_REQUIRED` links, `SUBSCRIPTION_REQUIRED`, and API errors — cleanly as non-retryable errors.
- A 15-minute prompt inactivity watchdog (paused while permission or elicitation dialogs are open or mirror tools are executing) so stalled `agy` turns fail cleanly instead of hanging indefinitely.

### Changed

- The answer of a turn Antigravity took on its own now stands below the "Antigravity · on its own" card, padded like any other answer, instead of inside the card's background. The card keeps the header, what woke Antigravity, the tool calls and the interruption note.
- Command and generic tool cards no longer show agy's `Created At:` / `Completed At:` lines; the run time is in the card header, and partial cards with only timestamp lines show `Running...`. The tool result itself is unchanged.

### Fixed

- Interactive `interaction_*` questions sent over `session/request_permission` now render as questions instead of `"Approve: …"` prompts and no longer fail the turn when a chosen option carries a `reject_*` kind; normal approval prompts surface `_meta["agy.security.warning"]` warnings and enrich generic titles with command or file details.
- `/agy logout` now calls ACP v1 `"logout"` first and falls back to `"auth/logout"` on `-32601` (Method not found).
- Spawned `agy acp` processes now set `AGY_CLI_DISABLE_AUTO_UPDATE="true"` by default, allow 90 seconds for cold `initialize` unpacking, clean up `.meta`, `brain/<id>/`, and `annotations/<id>.pbtxt` for empty probe and orphaned sessions, and tolerate up to 5 seconds for post-cancel prompt settling.
- Out-of-turn `usage_update` notifications now trigger an immediate background poll when live autonomous activity is showing so the finished card replaces the live line promptly; SQLite step usage parsing also accounts for protobuf field 10 (`responseTokens`), and mirror broker payloads cap huge outputs and diffs in memory.
- Failed `session/set_config_option` switches for `model` or `mode` now warn via UI notification instead of failing silently.
- Long answers in the "Antigravity · on its own" card showed `<truncated N bytes>` and lost their middle part. `agy` cuts fields of more than about 4 KB in `transcript.jsonl` and writes them whole only to `transcript_full.jsonl`; the package now reads `transcript_full.jsonl` and falls back to `transcript.jsonl` only when the full file is missing or empty, waiting briefly for the full transcript on newly truncated turns and decoding multi-byte UTF-8 safely across incremental reads. Cards recorded before this fix keep their cut text.
- Shell commands, file operations (`read`, `edit`, `write`), and searches whose path, query, or command line contains `workflow`, `subagent`, or `swarm` were shown as subagent cards. Explicit command, file, and search classifications now run before subagent title heuristics.
- Switching sessions (`/new`, `/resume`, `/fork`, `/agy sessions`), compacting, logging out, or switching away from an Antigravity model could leave the previous background watcher and live widget active and append autonomous turn cards or titles into the wrong Pi session. Watchers and previous-session ledgers are now stopped on transitions, and live out-of-turn activity clears when the user starts a new turn.
- Headless Pi runs (`pi -p`, subagents, workflows) no longer spawn `agy acp` during `session_start` to refresh a stale model catalog.
- Large prompts (> 110 KB / ~42k estimated tokens) on follow-up or resumed turns, and `pi-traffic-optimization` projections, no longer tear down the live session or fail with a bogus replay refusal in thin-client mode.
- Resuming a session (`pi --continue` / `/resume`) after a refused, failed, or aborted turn no longer locks the conversation out permanently, and SQLite checkpoint capture retries briefly across WAL flush lag.
- `/agy sessions` now records a SQLite checkpoint on imported anchors (enabling divergence checks), drops trailing unanswered user messages that would trip the prompt gate, extracts inline `tool_call` outputs, tears down an active ledger before re-importing the same conversation, and reports command errors via UI notifications.
- Background activity parsing now handles multiple `[Message]` blocks per `SYSTEM_MESSAGE`, cron schedules, anchored cancellation checks (ignoring `"was cancelled"` in command stdout), turn-state recovery after cancelled/errored turns, `manage_task status` non-terminal states, `baselineStep` replay prevention on attach, `Model: "inherit"` subagents without duplicate reasoning suffixes, trailing reminders on idle subagents, OSC escape sequences in task logs, and active/recent lookup filtering for empty tool result notes.
- Out-of-order `tool_call` updates can no longer downgrade a completed mirror tool's status, stray `tool_call_update` events no longer leak orphaned broker entries, permission and elicitation dialogs share one FIFO mutex, `agy_read`/`agy_write` errors render as error text, and `HumanPromptGate` accepts trimmed whitespace while restricting slash-command fallback to recent non-`/agy` commands.

## 0.2.3 - 2026-11-26

Upstream base: pi-antigravity-bridge 0.1.16.

### Fixed

- Background timers cancelled with `manage_task` (`kill`) — or cancelled early by a `TimerCondition` message — stayed listed as running in the widget above the editor because `agy` does not write a `messages/*.json` file for a cancelled timer. Task state now also reads `manage_task` results (`kill`, `status`, `list`) and message deliveries from `transcript.jsonl`.
- Timers of a minute or longer (`Timer: 35m`, `Timer: 2m 30s`, `Timer: 1h 5m`, ...) were shown as shell commands with their full prompt because the parser only matched durations in seconds (`30s`). Multi-unit durations are now recognized as timers and displayed compactly with their remaining time.

## 0.2.2 - 2026-11-26

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- `npm run test:e2e-resume` (`scripts/e2e/resume.mjs`): runs the real Pi in tmux against a stand-in for `agy` and checks `pi --continue` after Antigravity worked on its own, the refusal in a forked Pi session and `/agy sessions`, including every ACP request.

### Fixed

- A Pi session with an Antigravity conversation could not be continued after Pi restarted (`/resume`, `pi --continue`) once Antigravity had worked on its own after the last prompt: a background task, a timer or a subagent added steps, or a background command changed its status when it ended. The package took that for a branch and refused the next prompt. It now reopens the conversation with `session/resume` and sends only the typed prompt.

### Changed

- When the Antigravity conversation got further prompts after the point Pi continues from (`/tree` to an earlier message, a forked Pi session, another client), the refusal now says so instead of the generic replay refusal.
- The README describes how to continue a Pi session or an Antigravity conversation (`/agy sessions`) and why that stays within the thin-client boundary.

## 0.2.1 - 2026-11-25

Upstream base: pi-antigravity-bridge 0.1.16.

### Changed

- The README names the goal of the package: to use an Antigravity subscription sign-in only the way Google allows. It quotes the boundary from Google's AI Developers Forum with its sources, shows how the package keeps each condition, and says what it cannot promise: the boundary is not in Google's terms or docs, and the earlier note called the forum replies statements of Google staff, but their author is not marked as staff.

### Fixed

- The widget above the editor could leave pieces of a command on the editor border and the input line. agy's title for a multi-line command (and a background task without a short label) put line breaks into one widget line, so Pi's row count went off. Every widget line is now one terminal row.

### Added

- Tests that agy receives exactly the typed text, without Pi's system prompt, rules or tools, and that no Pi tool or MCP tool reaches Antigravity whatever the configuration says.

## 0.2.0 - 2026-11-25

Upstream base: pi-antigravity-bridge 0.1.16.

### Added

- README screenshots of the background widget, timers, the cards for turns Antigravity takes on its own, subagents and messages typed during a turn, plus a gallery preview image (`pi.image`). `scripts/screenshots/capture.mjs` takes them again against a scripted stand-in for `agy`.

### Removed

- `/agy mode` and `/agy bridge`. The thin client always uses Antigravity's own tools and never passes Pi's MCP servers, skills or `AGENTS.md`; both subcommands now only say so.
- The `AGY:native(default)` footer badge. It showed the tool mode, which nobody can change here.

### Changed

- All interface texts are English: upstream's Chinese notifications, errors and `/agy` help, and the fork's German widget, card and tool texts. The autonomous-turn card is now "Antigravity · on its own".

### Fixed

- A subagent that waits for its own timer shows "waiting for timer" right away, before agy writes the answer that ends its turn.
- `/agy mode pi-tools` reported a switch, saved `toolMode` to `antigravity.json` and took Antigravity's mirror tools out of Pi's active tools, while the bridge kept running agy-tools.

## 0.1.0 - 2026-11-25

Upstream base: pi-antigravity-bridge 0.1.16.

First release under the new name, as a thin client for consumer Antigravity accounts.

### Thin-client policy

- Pins the `agy-tools` mode. Pi's MCP servers, skills and `AGENTS.md` are never passed to Antigravity, and Antigravity's conversation databases are never written.
- Sends only prompts typed in the interactive Pi session, each once. Refuses Pi's automatic retries, `/goal` continuations, injected context, extension messages, RPC input and `!` shell output before any session work. Never makes up a prompt such as "Continue.".
- Refuses to replay earlier conversation, compaction summaries or another model's history, also on the new session-restore path of upstream 0.1.16.
- Refuses auxiliary requests (compaction, titles, recaps) and headless use (subagents, workflows, `pi -p`).
- An empty quota fails as `Antigravity quota exceeded (429)`, which Pi does not retry.

### Background activity

- A widget above the editor shows Antigravity's background tasks and timers, the turns it takes on its own, and its subagents with their model, reasoning level and current activity.
- A session card shows each turn Antigravity took on its own; it is never sent to a model.
- Tool cards say when a command went to the background, when a timer was set and which subagent was started.
- `PI_AGY_TRACE` logs every `session/update` from Antigravity to a local JSONL file.

### Steering

- A message typed while Antigravity works waits for the running turn instead of cancelling it, so background tasks and subagents keep running. Esc still cancels.

### Package

- Reports `pi-antigravity-thin-client` as the ACP client name.
- Published from GitHub Actions with npm Trusted Publishing and provenance.
