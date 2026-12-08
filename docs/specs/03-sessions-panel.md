# Phase 3 — Sessions Panel

## Before you start

Read `docs/specs/00-overview.md` (§2, §6.1, §8) and `docs/STATUS.md`.

## Goal

The primary-side-bar Sessions Panel showing every top-level session with collapsed and expanded
information, selection that other views can follow, reliable single vs double click, and the
per-session commands.

## Requirements

### 1. Contribution

- View container `soliscodeAiCoder` in the activity bar (icon: codicon-based SVG) containing TreeView
  `soliscodeAiCoder.sessions` ("Sessions").
- Welcome view (`viewsWelcome`) when empty: "No sessions yet" + [New Session] button.
- Remove/hide the phase-1 dev commands from the palette.

### 2. Tree content (`SessionsTreeProvider`)

- Roots: top-level sessions (not archived unless "Show Archived" is on). Sort: pinned first, then
  `requires_action`, `running`, then by last activity. (Grouping/filtering arrive in phase 7 — design
  the provider so a group layer can be inserted above sessions.)
- **Collapsed row** per overview §6.1: state icon from the §6.4 table, incl. "unseen result" and stop-reason
  variants (use `aggregateState` so a parent shows a child's
  `requires_action`), label = title fallback chain, description = `<harness> · <model>` (omit parts
  that are unknown), tooltip = `MarkdownString` with all collapsed + expanded fields.
- **Expanded children** in this order: Session ID, Working Directory, Mode, Model, Model Config,
  Speed, Thought Level, Usage, Other Settings (only if any). Rows for categories the agent doesn't
  expose are omitted. Each child has a distinct `contextValue` (e.g. `soliscodeAiCoder.field.model`).
- Usage formatting: `used/size` in k/M with percentage; cost formatted with `Intl.NumberFormat`
  using the reported currency (non-ISO units like `credits` shown as `<amount> credits`).
- `resourceUri` on the Working Directory row so it gets a folder icon.
- Use stable `TreeItem.id`s so expansion state survives refreshes; refresh only changed elements.

### 3. Click routing (`ClickRouter`)

- Every session row's `TreeItem.command` = `soliscodeAiCoder.internal.click(sessionId)`.
- Selection (`onDidChangeSelection`) sets the "current session" in a shared `SelectionService`
  (used by the info panel in phase 4) and, if that session's chat tab already exists, reveals it with
  `preserveFocus: true`. Never create a tab on selection.
- Double click = two clicks on the same id within `soliscodeAiCoder.doubleClickMs` (default 400 ms) →
  `soliscodeAiCoder.openChat(sessionId)` (phase 6 implements; for now a placeholder that logs).
- Keyboard: Enter on a focused session = open chat (keybinding with `when: focusedView == soliscodeAiCoder.sessions`).

### 4. Field interactions

- Session ID row: click copies the ID (status bar message "Copied").
- Working Directory row: context menu Reveal in Explorer (`revealInExplorer`), Open in New Window
  (`vscode.openFolder` with `forceNewWindow`), Copy Path.
- Mode/Model/Model Config/Speed/Thought Level rows: click → QuickPick of options (grouped selects
  shown with separators; booleans as On/Off) → `setConfig`. Show progress; on error, toast + log.
- Other Settings: children per option with the same QuickPick behavior.

### 5. Session context menu & commands

Register commands (with icons, `when` clauses by `viewItem` context values):
Open Chat, Rename (client-side `titleOverride`; empty restores agent title), Pin/Unpin,
Archive/Unarchive, Cancel Turn (`session/cancel`, only when running/requires_action), Close Session
(`session/close`, then process kill; confirm if running), Delete Session (only if agent supports
delete; confirm, irreversible), Copy Session ID, Reveal Working Directory, Open Protocol Log.
Pin/archive just set record flags in this phase (full management in phase 7).

### 6. View title actions

New Session (phase 7 implements full flow — for now: pick harness → pick workspace folder → create),
Refresh, Show/Hide Archived toggle (two commands swapped by context key), Collapse All.

## Out of scope

Info panel, git, chat UI, grouping/filtering, badges, notifications.

## Acceptance criteria

- Integration tests (mock agent): rows reflect title/harness/model updates live; expanded rows
  appear only for exposed categories; changing Model via the QuickPick sends
  `session/set_config_option` with the right id/value and the row updates from the response;
  usage formatting incl. unknown cost; aggregate state shows a child's `requires_action` on the parent.
- Unit test for `ClickRouter` single vs double click timing (fake timers).
- Selecting a session with an open (placeholder) chat reveals it; selecting one without does nothing.
