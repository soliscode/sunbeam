# SolisCode AI Coder

A VS Code extension (package `soliscode-ai-coder`, display name "SolisCode AI Coder") for running
and supervising several AI coding sessions (Claude Agent, Codex, Antigravity) through the
Agent Client Protocol (ACP), with deep links into VS Code's own Git, diff and Explorer views.

## Read first
- `docs/specs/00-overview.md` is the single source of truth: decisions, ACP mapping, data model,
  UI behavior, git/link rules, phase plan. Read it fully at the start of every session.
- `docs/STATUS.md` records what has been built, deviations from the spec, and open questions.
  Read it before starting work; update it before finishing.
- Work on one phase at a time: `docs/specs/0N-<name>.md`. Do not start the next phase unless asked.

## Workflow
- One branch per phase: `phase-N-<short-name>` off `main`. Never commit directly to `main`.
- Commit in small, reviewable steps with clear messages (imperative mood, e.g. "Add ACP traffic log").
- A phase is done only when its acceptance criteria pass and `npm run build`, `npm run lint`
  and `npm test` all succeed. Then summarize the phase in `docs/STATUS.md` and stop so the
  work can be reviewed in a GitLab merge request.
- If the spec is ambiguous or a decision in §2 of the overview would need to change, stop and ask
  instead of guessing. Small implementation choices: decide, then note them in `docs/STATUS.md`.

## Verify, don't assume
The ACP protocol, VS Code API and GitLens change often. Before relying on any of these, check the
live source and record differences in `docs/STATUS.md`:
- ACP docs: https://agentclientprotocol.com/llms.txt (v1 and v2 schema pages, Subagents, Plans,
  Session Config Options, Session List/Resume).
- ACP TypeScript SDK: current npm package name and version.
- ACP Registry JSON: https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json
- VS Code API for the engine version in `package.json`; built-in Git extension API typings.
- GitLens and built-in Source Control Graph command IDs (`vscode.commands.getCommands(true)`).
Where reality differs from the spec, follow reality and document it.

## Conventions
- TypeScript strict mode, esbuild bundle, ESLint + Prettier. No `any` without a comment explaining why.
- All command, setting, view and context-key IDs use the prefix `soliscodeAiCoder`
  (e.g. `soliscodeAiCoder.newSession`, `soliscodeAiCoder.sessions`).
  Virtual document schemes: `soliscode-plan:`, `soliscode-edit:`.
- Folder layout per overview §4: `harness/`, `acp/`, `model/`, `git/`, `views/`, `chat/`,
  `links/`, `attention/`.
- UI reads only from `SessionStore`; views never call ACP connections directly.
- Use the official ACP SDK; never hand-roll JSON-RPC. All v1/v2 differences live in the
  protocol adapters.
- Prefer built-in VS Code functionality (TreeViews, diff/multi-diff editors, Git extension API,
  QuickPicks, Output channels) over custom UI. Webviews only for the chat view.
- Unknown ACP update variants or enum values are logged and ignored, never thrown.

## Testing
- Unit tests for pure logic (adapters, state derivation, subagent patch rules, config labels,
  merge-base resolution, click timing).
- Integration tests with `@vscode/test-electron` against the scriptable mock ACP agent in
  `test/mock-agent/` (v1 and v2 scenarios). Extend the mock rather than calling real agents in tests.
- Git tests create temporary repos and worktrees; never touch the developer's real repos.
- Integration tests on Linux run under `xvfb-run -a`.

## Commands
- `npm run build` | `npm run watch` | `npm run lint` | `npm test` | `npm run package`
- F5 launches the Extension Development Host.

## Safety rules
- Never auto-approve ACP permission requests; always surface them to the user.
- Restrict `fs/*` requests to the session's effective roots (cwd + additionalDirectories).
- Never delete worktrees, branches or files the extension did not create; destructive actions
  require explicit user confirmation.
- Redact secrets and env values in logs. Never commit tokens, `.env` files or credentials.
- Launching agents requires a trusted workspace.
