# Phase 2 — Session model, protocol adapters, state derivation

## Before you start

Read `docs/specs/00-overview.md` (esp. §3, §5) and `docs/STATUS.md`. Re-check the live ACP docs for
Subagents, Agent Plan (+ Plan Operations RFD), Session Config Options, Session Modes, Session List,
Prompt Turn (usage updates), and the v2 migration guide.

## Goal

A single, event-emitting `SessionStore` that represents every top-level session and every subagent
with all information the panels need, fed by v1 and v2 protocol adapters. No UI yet except a debug
dump command.

## Requirements

### 1. Internal event vocabulary + adapters

- Define internal events (e.g. `MessageChunk`, `ToolCallUpsert`, `PlanUpsert`, `PlanRemoved`,
  `ConfigOptionsReplaced`, `ModeChanged`, `TitleChanged`, `UsageChanged`, `SubagentUpsert`,
  `SessionMessage`, `StateChanged`, `Notice`, `CommandsChanged`).
- `ProtocolAdapterV1`: maps v1 variants. Legacy `plan` → `PlanUpsert` with planId `"__legacy"`,
  type items. `tool_call` + `tool_call_update` → `ToolCallUpsert` (merge semantics).
  `current_mode_update` + `modes` from session responses → mode model.
- `ProtocolAdapterV2`: `plan_update`, `user_message`/`agent_message`/`agent_thought` upserts by
  `messageId`, `tool_call_update` as upsert with omit/null/value semantics (status may be
  `cancelled`), `state_update`, modes as config option category `mode`, `configId` naming.
- Unknown variants/enum values: keep raw payload, log at `info`, never crash. Unknown plan `type`
  must not drop the whole notification (catch per-update).

### 2. SessionStore

- Holds `SessionLive` objects (overview §5) keyed by id, plus a parent map for subagents at any
  depth. Child sessions get their own per-session data (transcript, plans, tool calls, files, usage,
  config, title) because their `session/update`s arrive under the child id.
- Emits fine-grained change events (`onDidChangeSession(id, changedKeys)`) and a coarse
  `onDidChangeTree`. Debounce UI-facing events (~50 ms) so streaming chunks don't thrash TreeViews.
- Subagent patch semantics exactly per spec: omitted = unchanged, `null` = clear (cwd /
  additionalDirectories then inherit from parent's **effective** value), `capabilities` and `state`
  replaced whole. First `subagent_update` fixes the parent; reject reparenting/cycles (log).
- Effective cwd/roots computation for children (inherit separately).
- `isWorktree` for a child: effective cwd ≠ parent's effective cwd AND it is a git worktree root
  (ask `GitService` lazily; phase 5 provides the implementation — use an interface + stub now).
- Cost rule: display each session's own reported cost; never sum children into parents; missing cost
  = unknown.

### 3. State derivation (`StateDeriver`)

- v1 top-level: `requires_action` if any pending permission/elicitation request targets this session;
  else `running` if a `session/prompt` is in flight; else `idle`. Record last `stopReason`.
- v2 top-level: use `state_update`; if never received, fall back to the v1 derivation.
- Subagents: use `subagent_update.state`; no state ⇒ `undefined` (render as "—", not running).
  Pending permission requests for a child also force `requires_action` locally.
- On disconnect: every session in that connection's tree → `unknown`; pending requests cancelled.
- Also expose `aggregateState(sessionId)` = "most urgent" of self and descendants
  (`requires_action` > `running` > `idle` > `unknown`) for badges and parent icons.

### 4. Config/mode/model accessors

- `getConfig(session, category)` → `{ option, currentLabel }` for `mode`, `model`, `model_config`,
  `speed`, `thought_level`; `other` returns a list. Resolve labels from flat or grouped select
  options; booleans render On/Off. Legacy modes populate "Mode" if no `mode` config option exists.
- `setConfig(session, optionId, value)` → `session/set_config_option` (or `session/set_mode` for
  legacy modes); response replaces the full option set. Refuse for subagents.

### 5. Modified-file tracking (`ModifiedFilesTracker`)

- Evidence sources: tool call `content` items of type `diff` (`path`, `oldText`, `newText`);
  `locations[].path` of tool calls whose `kind` is `edit`, `delete` or `move` once status is
  `completed`; `fs/write_text_file` requests served by us.
- Per file keep: absolute path, first/last toolCallId, edit count, last `oldText`/`newText` pair
  (for per-edit diffs in chat), `kind` (added/modified/deleted when inferable).
- Attribute to the session whose id carried the update (children track their own).
- Expose `getAgentFiles(sessionId)`; the git-derived "all branch changes" list is phase 5.

### 6. Session records & persistence (records only)

- `SessionRecord` (overview §5) persisted to `workspaceState` on create/rename/pin/archive/close and
  on title/cwd changes. Subagent records are NOT persisted (they are re-announced by the agent).
- Store a bounded transcript cache per session (last N = 500 items, setting later) in
  `storageUri` files, written debounced; used only by phase 8.

### 7. Debug command

`soliscodeAiCoder.dev.dumpStore` writes the store as JSON to an untitled document.

## Out of scope

Views, git implementation, chat UI, reconnect.

## Acceptance criteria

- Unit tests for: both adapters (every variant in overview §3.3), subagent patch/inherit/cycle rules,
  state derivation table (v1 & v2, incl. disconnect and pending child permission), config label
  resolution (grouped selects, booleans, legacy modes), cost rule, modified-file evidence rules,
  unknown-variant resilience.
- Integration test with mock agent scenario containing nested subagents (one in a worktree cwd),
  two plans (items + markdown), a plan removal, usage with and without cost: dump matches a golden
  JSON snapshot.
