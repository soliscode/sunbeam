# Changelog

All notable changes to this extension are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.1.0] - 2026-12-31

Work on GitHub issues and pull requests from Sunbeam, queued prompts that survive a reload, and fixes for saved data,
reconnects and Linux.

### Added

- **GitHub Pull Requests integration**: with the GitHub Pull Requests extension installed, right-click an issue for
  **Start Sunbeam Session for Issue…** (a new worktree on an `issue-<N>-<slug>` branch, with a "Work on issue" prompt)
  or **Add Issue to Sunbeam Chat**. Right-click a pull request for **Review Pull Request with Sunbeam…** or **Start
  Sunbeam Session for Pull Request…**, on a new worktree of the pull request's branch.
- **Queued prompts survive a reload**: prompts queued while the agent works come back to the composer after a window
  reload, quit or crash, and are sent only when you press Enter. A prompt that may already have been sent says so.
  Images are not kept; a notice says which ones to attach again.
- A warning in the log when a start preset holds a `${env:…}` template, which presets don't expand.
- Each GitHub release includes a CycloneDX software bill of materials.

### Changed

- Archiving or closing a session in the middle of a turn cancels the turn first. The turn ends as cancelled, without
  an error.
- Answers to permission requests and questions are saved to the cached transcript at once. A restored card with no
  answer saved says "No answer recorded".
- Dictation on macOS allows 60 seconds for the first-run permission prompt, and the hints name your Dictation
  shortcut.

### Fixed

- Saved prompts and other stored settings (MCP approvals, sign-in methods, managed MCP servers) could be lost when
  VS Code sent back an older copy of them just after a save.
- On Linux, new repository prompts in `.sunbeam/prompts` and branch changes could go unnoticed. Sunbeam now also
  checks every 5 seconds.
- After a reload, a new permission request or question could take over an old card from the cached transcript.
- Review findings and other cards Sunbeam adds to the chat were lost when the agent replayed the history.
- Archiving a session while it reconnected left its agent running.
- **Add to Chat** asked which session to use even when the session selected in the sidebar could take it.
- Terminal cards: client terminals show their command instead of an ID, and terminals of an earlier agent process
  stop spinning and are no longer taken over by a new process's terminals.
- Search Sessions results keep their order (latest activity first) while you type.
- A walkthrough or plan card arriving as you turn them back on keeps its default open state.
- An unknown setting category from an agent is logged once instead of on every update.
- The third-party notices list every shipped version of a package.

## [1.0.0] - 2026-12-20

The first public release. Run and supervise several AI coding sessions from VS Code through the Agent Client
Protocol (ACP).

### Added

- **Harnesses**: Claude Agent, Codex and Antigravity, resolved from the ACP Registry, plus custom command harnesses
  in `sunbeam.harnesses`. **Manage Harnesses** edits them and adds any agent from the registry.
- **Sessions panel**: every session with its state, harness, model, mode and usage; archive, group, filter and
  rename sessions.
- **Session Info panel**: the selected session's branch and base, plans, modified files with diffs against the
  merge-base, and subagents.
- **Chat tab per session**: tool calls, diffs, terminal output, plans, permission and question cards, slash
  commands, `@` file attachments and dictation. **Review** shows findings as cards with **Fix Selected** and
  **Fix All**.
- **Prompt Library**: saved prompts with per-agent variants and variables, picked with `//` in the prompt box,
  shared by a repository in `.sunbeam/prompts/`.
- **New Session**: a form with harness, start options and presets, folder, an optional new git worktree, a title and
  a first prompt. **Manage Presets** edits each harness's start presets and the defaults.
- **From anywhere in VS Code**: Fix with Sunbeam, Add to Chat, Resolve Merge Conflicts with Sunbeam and Fix Test with
  Sunbeam.
- **MCP servers**: Manage MCP Servers, with discovery from MCP marketplaces.
- **Attention signals**: a badge, a status bar summary and notifications when a session needs you.
- **Reconnect after a window reload** through ACP `session/resume` or `session/load`, a cached transcript for agents
  that can do neither, and **Import Sessions from Harness…**.
- A protocol log per agent process, with secrets redacted.
