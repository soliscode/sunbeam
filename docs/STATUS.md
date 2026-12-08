# Status

## Phase 1 — Scaffold, harness registry, ACP connection, protocol traffic log ✅

Branch: `phase-1-scaffold-acp`. Live sources verified on 2026-12-08.

### What was built

| Area | Files |
|---|---|
| Scaffold | `package.json` (engine `^1.106.0`, activation on Sessions view + `onStartupFinished`, limited untrusted-workspace support), `tsconfig.json` (strict), `scripts/build.mjs` (esbuild: extension, test bundles, mock agent), `eslint.config.mjs`, `.prettierrc.json`, `.vscode/launch.json` (F5) |
| Harness registry | `src/harness/` — `types.ts` (`HarnessDefinition` incl. `modelProvider` pass-through), `builtins.ts`, `resolve.ts` (registry → launch spec, settings merge, `${env:…}`/`${userHome}`/`${workspaceFolder}`/`${cwd}` templates), `registryCache.ts` (global-storage cache, ≤ daily refresh, offline), `binaryInstaller.ts` (download + sha256 + extract), `HarnessRegistry.ts`; command `soliscodeAiCoder.showHarnesses` (+ `refreshRegistry`) |
| ACP connection | `src/acp/AcpConnection.ts` (spawn without shell, negotiation, auth retry, typed methods, `onSessionUpdate`, `onDisconnected`, close-before-kill), `protocol/driver.ts`, `protocol/v1.ts`, `protocol/v2.ts` (all v1/v2 wire differences), `processTransport.ts`, `streamTap.ts`, `authentication.ts` |
| Client handlers | `src/acp/ClientHandlers.ts` (fs with root restriction incl. symlinks, `onDidWriteFile`), `VscodeFileAccess.ts` (open buffers win; `WorkspaceEdit` for open docs), `TerminalManager.ts` (child_process terminals, byte-limit truncation, output events), `InteractionBroker.ts` + `QuickPickInteractionBroker.ts` (cancellable, never auto-approves) |
| Traffic log | `src/acp/TrafficLog.ts`, `trafficFormat.ts`, `redact.ts`; command `soliscodeAiCoder.showProtocolLog`; global `SolisCode AI Coder` log channel |
| Dev commands | `src/devCommands.ts`: `dev.startSession`, `dev.prompt`, `dev.stopSession` (palette-visible only with context `soliscodeAiCoder.dev`, set when not running in Production mode) |
| Mock agent | `test/mock-agent/mockAgent.ts` + `scenarios/*.json` (v1, v2, v1-only, auth, crash, cancel) |
| Tests | `test/unit/*` (46 tests incl. full v1/v2 flows against the mock in plain Node), `test/integration/*` (7 tests in VS Code via `@vscode/test-electron`) |

### Acceptance criteria

- `npm run build && npm run lint && npm test` pass (lint = `tsc --noEmit` + ESLint + Prettier check).
- Integration (mock, v1 and v2): initialize → new session → prompt → all scripted updates received in order →
  permission answered → fs read/write and terminal served → stop reason → close. Covered in
  `test/unit/acpConnection.test.ts` (exact update order asserted for both versions) and again inside VS Code in
  `test/integration/extension.test.ts` (unsaved buffer read, undoable `WorkspaceEdit` write, v2 behind setting).
  Integration tests pass on VS Code **1.106.0** (minimum engine) and current stable.
- Traffic log: redacted, timestamped (by `LogOutputChannel`), level changes apply live (unit + integration tests).
- Real agents (macOS arm64), using the same code path as `dev.startSession` but run headless from a Node script
  (registry → npx launch → `initialize` → `session/new` → `session/close`; **no prompts were sent** to avoid using
  account quota):

  | Harness | v1 | v2 requested | Notes |
  |---|---|---|---|
  | Claude Agent (`@agentclientprotocol/claude-agent-acp@0.115.1`) | ✅ session created | ✅ negotiates v2 | auth methods: 2 × `terminal` |
  | Codex (`@agentclientprotocol/codex-acp@2.13.0`) | ✅ session created | ✅ negotiates v2 | auth methods: 3 × `agent` |
  | Gemini CLI (`@google/gemini-cli@0.72.1 --acp`) | ⚠️ starts, `session/new` → `-32000` auth required | selects v1 → our v2→v1 reconnect works | not authenticated on this machine; the auth QuickPick path is triggered as designed |
  | Google Antigravity (`antigravity-acp` 1.5.2, registry **binary**) — not a built-in, checked on request | ✅ after `authenticate("oauth-personal")` (re-used the stored Antigravity CLI credentials silently) | ✅ falls back to v1 (see deviation 15) | first real use of the binary installer: download, sha256, unzip and launch all worked; auth methods are 4 × `agent` |

  **Still to do by a reviewer:** F5 → "Dev: Start Session" / "Dev: Send Prompt" with each agent through the UI.

### Deviations from the spec (reality wins)

1. **SDK**: `@agentclientprotocol/sdk@2.13.2` (pinned). It uses an app API (`client()` / `agent()`, `onRequest`,
   `connect(stream)`) instead of the old `ClientSideConnection`. v1 = default import, v2 =
   `@agentclientprotocol/sdk/experimental/v2` (Preview). `zod` is a required peer dependency.
2. **Registry IDs differ from our IDs**: `claude-agent` → `claude-acp`, `codex` → `codex-acp`, `gemini-cli` →
   `gemini` (mapping in `harness/builtins.ts`). Distribution kinds seen: `npx`, `binary` (per-platform
   `archive` + `cmd` + `sha256`), `uvx`. Preference: npx → binary for this platform → uvx; anything else gives an
   error with a "Configure command…" action.
3. **ACP v2 removes client `fs/*` and `terminal/*`** (and the `fs`/`terminal`/`plan`/`subagents` client
   capabilities). Our fs/terminal handlers only serve v1 connections. Consequence for phase 2: on v2 the
   `fs/write_text_file` evidence for modified files does not exist; only tool-call evidence does.
4. **v2 shape changes the overview does not mention**: `session/load` removed (`loadSession` maps to
   `session/resume` with `replayFrom: {type: "start"}`); `session/set_mode` removed (`setMode` throws on v2);
   config options use `configId` and `set_config_option` needs a `type` (`id`/`boolean`); `session/prompt` only
   acknowledges insertion (`messageId`), and the turn ends with an idle `state_update` (`AcpConnection.prompt`
   waits for it on v2 so both versions return a stop reason); `tool_call` removed (`tool_call_update` upserts);
   legacy `plan` removed; auth is `auth/login` with `methodId` and env as `[{name, value}]`; permission requests
   carry `title` + `subject` (`tool_call` → `toolCall.toolCallId`, `command` → `command`/`cwd`/`toolCallId`).
5. **v2 diff content has no `oldText`/`newText`**: `{type: "diff", changes: [{operation, path, oldPath?}],
   patch?: {format: "git_patch", text}}`. This affects the single-edit diff link in overview §6.3 (see open
   questions).
6. **Negotiation fallback**: when v2 is requested and the agent selects v1, a v1-only agent may not accept a
   repeated `initialize`, and the v2 SDK cannot parse a v1 response. We kill the process and reconnect with a v1
   `initialize` (verified with Gemini CLI).
7. **Unknown update variants on v1**: the v1 SDK rejects unknown `session/update` variants before handlers run.
   The stream tap logs the original message, then renames such notifications to
   `_soliscode/unknown_session_update`, which the SDK delivers (in order) to our fallback handler. They are emitted
   with `known: false`. The v2 SDK passes unknown variants through natively. A *known* v1 tag with a malformed
   payload is still dropped by the SDK (it logs to the console); it is not passed through.
8. **Engine `^1.106.0`**: `viewsContainers.secondarySidebar` became stable in 1.106 (behind the proposed API
   `contribSecondarySidebar` in 1.104–1.105). TreeView `badge` needs 1.72 and `vscode.changes` 1.86 or later.
9. **Traffic log**: the session ID is unknown when the process starts, so entries are buffered until a session is
   bound (falling back to `ACP: <harness> (#n)` after 10 s or on an error). Our `log.level` setting decides what
   is written. Payloads are written with `info()` so the channel's own log level cannot hide them. Agent stderr is
   pattern-redacted (`name=value` secrets). Channels outlive crashed connections for inspection and are disposed
   on deactivate.
10. **Settings**: only the settings used in phase 1 are contributed (`harnesses`, `registryUrl`,
    `experimental.protocolV2`, `log.level`); later settings arrive with their phases.
11. **Folder layout**: added `src/util/` (logger interface, VS Code-free emitter) so `acp/` and `harness/` logic
    is unit-testable outside VS Code.
12. **Terminals**: with `args`, the command is spawned directly. A bare command line (no `args`) runs via the
    platform shell (`$SHELL -c` / `cmd /c`), as a user would type it. Terminal `cwd` is not restricted to roots
    (the overview restricts only `fs/*`). Processes are killed as a group on POSIX.
13. **fs write to an open document**: applied via `WorkspaceEdit` (undoable), then **saved**, because agents expect
    the content on disk when they run tools next.
14. **Auth** is triggered when a session-setup call fails with `-32000`. The user picks a method:
    `agent` → `authenticate`/`auth/login`; `terminal` → a VS Code terminal runs the harness command plus the
    method's args/env, then the user confirms. Then the call is retried once.

15. **Agents that misreport v2**: Google Antigravity ACP 1.5.2 answers a v2 `initialize` with
    `protocolVersion: 2` but a v1-shaped body (`agentCapabilities`, no `info`), which the v2 SDK rejects. The v2
    driver treats such a response as "agent selected v1" and reconnects with v1. The v1 driver always reports v1,
    whatever number the agent echoes. Covered by the `misreport-v2` mock scenario.

### Small implementation choices

- Root checks are lexical **and** symlink-resolved (`realpath`), so links inside a root cannot escape it.
- `cancel()` on v1 resolves the session's pending permission/elicitation requests as `cancelled` (v1 rule). On v2
  it does not (the agent sends `$/cancel_request`, which aborts the handler's signal).
- `subagent_update` roots are tracked in the connection (omit = unchanged, `null` = inherit the parent's) so fs
  requests from a subagent use its own roots. Only `session/cancel` is allowed for subagent IDs.
- `shutdown()` sends `session/close` (2 s timeout each) when supported, then kills the process.
- Elicitation in the QuickPick broker: form fields one by one (string/enum/number/integer/boolean/multi-select);
  URL mode offers Open/Decline.

### Findings for later phases

- Codex sends a non-standard config option category `collaboration_mode`. Phase 2 should map unknown categories
  to `other` and log them. Claude sends `model_config` (`ultracode`).
- Gemini CLI 0.72.1 (v1): `loadSession` only — no `session/list`, `resume` or `close`. Phase 8 reconnect must use
  `session/load` for it.
- Claude and Codex advertise list/resume/close/delete/additionalDirectories on v1.

- Antigravity ACP (v1): load/list/resume, no close/delete; config categories `model`, `thought_level`, `mode`.
  It reads `~/.gemini/antigravity-acp/settings.json`, not the CLI's. Its stored login is only used once the client
  calls `authenticate`, so the auth QuickPick will appear once per new connection until we remember the chosen
  method (phase 8 candidate).

### Open questions

0. **Antigravity as a harness**: it is in the ACP Registry (`antigravity-acp`, binary only) and works. D3 lists only
   Claude Agent, Codex and Gemini CLI. Should Antigravity become a built-in (replace or join Gemini CLI)? Until
   then it can be added as a custom harness in settings.

1. **v2 single-edit diff** (overview §6.3, phase 6): v2 diffs carry a git patch instead of `oldText`/`newText`.
   Proposal: reconstruct the old text by reverse-applying the patch to the current file. Fallback: show the patch
   as a virtual document.
2. **Windows**: registry `npx` resolves to `npx.cmd`, which Node refuses to spawn without a shell. Options:
   resolve `npx-cli.js` and run it with `node`, or prefer the `binary` distribution on Windows. Proposed for
   phase 8.
3. `npm audit` reports vulnerabilities in dev-only test tooling (mocha's `glob`/`diff`/`serialize-javascript`).
   They are not shipped in the VSIX.
