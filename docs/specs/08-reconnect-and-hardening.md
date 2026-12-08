# Phase 8 — Reconnect after reload, resilience, packaging

## Before you start

Read `docs/specs/00-overview.md` (§8, §3.2, §3.5 connection-loss rules) and `docs/STATUS.md`.
Re-check the live ACP docs for Session List, Session Resume/Load, Session Close, and (v2) Session
Resume Replay / Replay Complete Signal.

## Goal

Sessions survive a VS Code window reload (agent processes do not — sessions are re-attached via ACP),
the extension degrades gracefully on every failure, and it is ready to package and publish.

## Requirements

### 1. Reconnect

- On activation: load `SessionRecord`s → show each non-archived session as `unknown`
  ("disconnected", `$(debug-disconnect)` icon) immediately, with cached title/branch.
- If `soliscodeAiCoder.reconnectOnStartup` (default true): for each, launch its harness (cwd = record cwd;
  if the cwd no longer exists, mark "missing folder" and stop), `initialize`, then:
  - `session/resume` if `sessionCapabilities.resume` (v2: resume, with `replayFrom` when supported);
  - else `session/load` if `loadSession` (history is replayed → rebuild transcript, mark replayed
    items; `subagent_update`s before the response are historical and grant no capabilities);
  - else mark "cannot reconnect (agent has no resume/load)" and keep the cached transcript read-only.
- Without auto-reconnect: reconnect on first Open Chat or explicit "Reconnect" command.
- Limit concurrency (default 3 parallel launches); show progress in the status bar item.
- After resume/load: request nothing for children; wait for re-announcement (agent must re-announce
  ancestors before live child updates). Children not re-announced are not shown.
- Transcript: if replay available, replace cache; else show the cached transcript with a divider
  "— earlier history from local cache —".
- Command "Import Sessions from Harness…": uses `session/list` (filtered by cwd = workspace folders)
  to let the user pick existing agent sessions (e.g. started in a CLI) and resume them into the panel.

### 2. Resilience

- Agent process crash mid-turn → session `unknown`, chat banner "Agent exited (code X). Reconnect?",
  pending permission cards disabled, tool calls left as last reported (no invented final status).
- Protocol errors: show toast once per session per minute; full details in protocol log.
- Git unavailable / repo deleted / worktree removed externally → sections hide or show a warning row;
  no exceptions bubble to the user.
- Huge outputs: cap transcript cache size (setting `soliscodeAiCoder.transcript.cacheItems`, default 500)
  and terminal output per tool call (default 1 MB, truncated marker).
- Extension deactivate: `session/close` (if supported) with a short timeout, then kill processes.

### 3. Performance checks

- 20 concurrent mock sessions streaming: Tree refreshes stay debounced, extension host CPU acceptable;
  document numbers in `docs/STATUS.md`.

### 4. Packaging & docs

- `README.md` (features with screenshots/GIFs placeholders, harness setup for Claude Agent / Codex /
  Antigravity, settings table, privacy note: no telemetry), `CHANGELOG.md`, `LICENSE`.
- `vsce package` produces a working `.vsix`; CI workflow (GitHub Actions) runs lint, unit and
  integration tests (xvfb on Linux) on push/PR.
- `docs/ROADMAP.md` listing deferred items: diff-editor permission approvals, aggregate cost header,
  fork session, persistent agent host process, local-model harnesses (Harbor, MLX, Ollama via an ACP
  agent such as goose or a thin adapter), ACP v2 by default once stable.

## Acceptance criteria

- Integration test: start mock sessions (one supports resume, one only load, one neither) → reload
  the extension host (or simulate by disposing and re-activating) → each follows its path; transcript
  replay vs cache behavior correct; subagent re-announcement handled; missing cwd handled.
- Crash test: kill the mock agent mid-turn → state `unknown`, banner shown, Reconnect works.
- `.vsix` installs into a clean VS Code and all three panels work against the mock agent.
