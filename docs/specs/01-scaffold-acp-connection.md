# Phase 1 — Scaffold, harness registry, ACP connection, protocol traffic log

## Before you start

Read `docs/specs/00-overview.md` completely. Then read the live ACP docs for: Initialization,
Session Setup, Prompt Turn, File System, Terminals, Elicitation, Subagents (client capability only),
Transports, and the v1 + v2 schema pages (<https://agentclientprotocol.com/llms.txt>). Fetch the ACP
Registry JSON (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) and inspect
the real `agent.json` shape for Claude Agent, Codex and Antigravity before writing the harness code.
Note any differences from the overview in `docs/STATUS.md`.

## Goal

A buildable extension that can launch an ACP agent, initialize it, create a session in a folder,
send a prompt, and log all protocol traffic — with no UI beyond commands and an Output channel.

## Requirements

### 1. Project scaffold

- TypeScript (strict), esbuild bundling, ESLint, Prettier, `@vscode/test-electron` (or
  `@vscode/test-cli`), npm scripts: `build`, `watch`, `lint`, `test`, `package` (vsce).
- `engines.vscode`: choose the lowest version that supports every API used across all phases
  (TreeView badge, `vscode.changes`, secondary side bar contribution if you use it); document it.
- Activation: on the Sessions view, on our commands, and `onStartupFinished` (for reconnect, phase 8).
- Require workspace trust to launch agents (`capabilities.untrustedWorkspaces: { supported: "limited" }`).
- Folder layout as in overview §4. Add `docs/STATUS.md`.

### 2. Harness registry (`harness/`)

- `HarnessDefinition { id, displayName, icon?, source: 'registry' | 'settings' | 'custom',
  launch: { command, args, env?, cwdPolicy }, protocolPreference?: 1 | 2 }`.
- Built-in IDs: `claude-agent`, `codex`, `antigravity`. Resolve their launch specs from the ACP
  Registry (cache the JSON in `globalStorageUri`, refresh at most daily, work offline from cache).
  Support the registry's distribution kinds that apply to a desktop (e.g. npx/package-runner,
  binary); if a kind cannot be launched, show a clear error with a "Configure command…" action.
- Setting `soliscodeAiCoder.harnesses` lets the user override any built-in (command/args/env) or add
  **Custom command** harnesses. Settings win over registry.
- Design the definition so a future harness can be "ACP agent X configured to use a local model
  provider" (Harbor/MLX/Ollama next wave): allow extra `env` and `args` templates, and an optional
  `modelProvider` descriptor that is passed through untouched. No local-model logic in this phase.
- Command `soliscodeAiCoder.showHarnesses`: QuickPick listing harnesses with resolved command + source.

### 3. ACP connection (`acp/AcpConnection`)

- Spawn the harness process (`child_process.spawn`, no shell), stdio JSON-RPC via the official ACP
  TypeScript SDK (client side). Capture stderr into the traffic log.
- `initialize` sends `protocolVersion` = 2 only if `soliscodeAiCoder.experimental.protocolV2` is true,
  else 1; accept whatever the agent negotiates and record it. Store `agentInfo`, `agentCapabilities`,
  `authMethods`.
- Advertise client capabilities: `fs.readTextFile`, `fs.writeTextFile`, `terminal` (v1), `plan: {}`,
  `subagents: {}`, elicitation (if supported by the SDK version), `clientInfo` with name/version.
- Authentication: if the agent requires auth, surface its `authMethods` in a QuickPick and call
  `authenticate` (v2: `auth/login`). Terminal-type auth methods open a VS Code terminal running the
  given command. Never handle credentials ourselves.
- Expose typed methods: `newSession`, `loadSession`, `resumeSession`, `listSessions`,
  `closeSession`, `deleteSession`, `prompt`, `cancel`, `setMode`, `setConfigOption`, and an event
  `onSessionUpdate(sessionId, update)`. Unknown update variants are passed through, never thrown on.
- Process lifecycle: detect exit/crash → emit `onDisconnected(reason)`; kill process on `dispose`;
  `session/close` before kill when supported.

### 4. Client handlers (`acp/ClientHandlers`)

- `fs/read_text_file`: read through VS Code (`workspace.textDocuments` first so unsaved editor
  buffers win, else `workspace.fs`); honor `line`/`limit`. Reject paths outside the session's
  effective roots (cwd + additionalDirectories; for a subagent, its own effective roots).
- `fs/write_text_file`: write via `WorkspaceEdit` when the doc is open (so undo works), else
  `workspace.fs.writeFile`; record the path for modified-file tracking (phase 2 hook: emit event).
- `terminal/*` (v1): run with `child_process`, honor `cwd` (default = session effective cwd), `env`,
  `outputByteLimit`, truncation, `wait_for_exit`, `kill`, `release`. Emit output events for the chat
  transcript (phase 6). Do not open VS Code terminals for these.
- `session/request_permission` and `elicitation/create`: route to a pluggable `InteractionBroker`.
  In this phase the broker shows a modal-free QuickPick / input; phase 6 replaces it with chat cards.
  Must support cancellation (`cancelled` outcome when the turn is cancelled, `$/cancel_request`).

### 5. Protocol traffic log (feature 7)

- One `LogOutputChannel` per connection: `ACP: <harness> (<short session id>)`; plus a global
  `SolisCode AI Coder` channel for extension logs.
- Log every JSON-RPC message in/out with direction arrows and timestamps at `trace`; summaries at
  `info`; respect `soliscodeAiCoder.log.level`. Pretty-print, truncate payloads > 8 KB with a marker.
- Redact values whose keys look like secrets (`token`, `key`, `secret`, `password`, `authorization`)
  and all `env` values.
- Command `soliscodeAiCoder.showProtocolLog` (with session picker when invoked from palette).

### 6. Mock agent for tests (`test/mock-agent/`)

- A Node script using the SDK's agent side, driven by a JSON scenario file: emits scripted
  `session/update`s (chunks, tool calls with diff content and locations, plans incl. `plan_update`
  and `plan_removed`, `usage_update`, `config_option_update` with all six categories,
  `session_info_update`, `subagent_update` with nested children and worktree cwd, `state_update` for
  v2), issues permission requests and fs/terminal requests, supports list/load/resume/close.
- It must be able to negotiate v1 or v2 per scenario. This mock is reused by every later phase.

### 7. Temporary commands (dev only, hidden behind `soliscodeAiCoder.dev` context)

`soliscodeAiCoder.dev.startSession` (pick harness + folder → new session), `soliscodeAiCoder.dev.prompt`
(input box → prompt, streams text to the global log). Remove or hide in phase 3.

## Out of scope

Any TreeView/webview UI, git, persistence.

## Acceptance criteria

- `npm run build && npm run lint && npm test` pass.
- Integration test: mock agent (v1 and v2 scenarios) → initialize → new session → prompt → all
  scripted updates received in order → permission request answered → fs read/write and terminal
  requests served → stop reason received → close.
- Manually: starting Claude Agent, Codex and Antigravity from the dev command works on a real
  machine with those agents installed/authenticated (document results in `docs/STATUS.md`).
- Traffic log shows redacted, timestamped traffic; level setting changes take effect live.
