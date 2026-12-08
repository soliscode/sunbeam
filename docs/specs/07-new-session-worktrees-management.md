# Phase 7 — New Session flow, worktrees, session management, attention signals

## Before you start

Read `docs/specs/00-overview.md` (§2 D9, §6.1, §7, §8) and `docs/STATUS.md`.

## Goal

A complete New Session flow with an optional new git worktree, worktree cleanup, pin/archive/
group/filter in the Sessions Panel, and attention signals (badge, status bar, notifications).

## Requirements

### 1. New Session flow (`soliscodeAiCoder.newSession`)

Multi-step QuickPick (`createQuickPick` with back button):

1. Harness (last used first; shows auth status if known).
2. Folder: workspace folders, "Browse…", recent session cwds.
3. Isolation (only if the folder is in a git repo):
   - **Current branch** — work in the folder as is.
   - **New worktree** — inputs: branch name (default `agent/<harness>-<yyyyMMdd-HHmm>`), source branch
     (default current branch), location (setting `soliscodeAiCoder.worktrees.location`). Create with
     `git worktree add -b <branch> <path> <source>` (via the Git API if it supports worktrees, else
     the git CLI found by the Git extension). Open the worktree repo in SCM.
4. Optional initial prompt (input box; empty = just create).
Then: launch harness with cwd = folder or worktree, `session/new`, record `baseRef` (= source branch
for new worktrees), `startCommit`, `createdWorktree`, select the session, open its chat, send the
initial prompt if given.

### 2. Worktree cleanup (`soliscodeAiCoder.cleanupWorktrees`)

- Lists worktrees **created by this extension** (from records), with: branch, path, owning session
  state (closed/archived/active), uncommitted change count, ahead/behind vs base.
- Multi-select QuickPick; default selection = worktrees whose session is closed or archived AND
  that have no uncommitted changes.
- Confirm dialog listing what will be removed (irreversible): `git worktree remove` (no `--force`
  unless the user ticks "Include worktrees with uncommitted changes" in a second explicit confirm),
  optional "Also delete branch" (only if merged into base, else skip with a note). Never touch
  worktrees not created by us.
- Offer cleanup when archiving a session that owns a clean worktree ("Remove its worktree too?").

### 3. Session management in the Sessions Panel

- **Pin/Unpin**: pinned sorted first, `$(pinned)` shown in description prefix.
- **Archive/Unarchive**: archive closes the session's connection (after confirm if running) and
  hides it unless "Show Archived" is on; archived rows are dimmed (description "archived").
- **Group By** (view title submenu, persisted): None (default), Workspace Folder, Harness, State,
  Custom Group. Group nodes are collapsible with counts; custom groups set via "Move to Group…"
  (QuickPick with create-new).
- **Filter** (view title submenu, persisted, shown in view `description` when active): State
  (multi), Harness (multi), "Needs attention only". Plus a text filter command (`soliscodeAiCoder.filter.text`,
  matches title/cwd/branch) using an InputBox; clear via title action.
- Bulk: "Archive All Idle", "Close All" (confirm).

### 4. Attention signals

- **Badge** on `soliscodeAiCoder.sessions` view: number of sessions/subagents in `requires_action`
  (tooltip lists them). Cleared to undefined at 0.
- **Status bar item** (left): `$(hubot) 3 running · 1 needs you`; hidden when no sessions; click →
  if any `requires_action`, open that session's chat scrolled to the pending card; else focus the
  Sessions view. Background color `statusBarItem.warningBackground` while anything needs action.
- **Notifications** on transition into `requires_action` (session or subagent) and on turn
  completion of a session whose chat isn't visible (completion notices off by default:
  `soliscodeAiCoder.notifications.onTurnEnd`). Policy `soliscodeAiCoder.notifications`:
  `always | whenUnfocused | never` (default `whenUnfocused` = window not focused OR the session's chat
  not visible). Message: "\<title> needs your input: \<tool title>" with buttons Open / Dismiss.
  Coalesce bursts (max one per session per 10 s).
- **Window title / tab**: when a chat tab's session needs action, prefix its tab title with "● ".

## Out of scope

Reconnect (phase 8).

## Acceptance criteria

- Integration tests on a temp repo: New Session with "New worktree" creates the worktree and branch,
  records baseRef = source branch, session cwd = worktree, merge-base equals source tip; cleanup
  defaults/selection rules; refusal to remove dirty worktrees without the second confirm; never lists
  foreign worktrees.
- Grouping/filter/pin/archive persist across reload and render correctly.
- Badge count, status bar text and notification policy covered with fake window focus state.
