# SolisCode AI Coder

Run and supervise several AI coding sessions at once (Claude Agent, Codex, Antigravity, or any agent that
speaks the [Agent Client Protocol](https://agentclientprotocol.com)) from VS Code.

Other ACP extensions start from the chat. This one starts from supervision: a dashboard of every session and
its subagents, with what each is doing and what it changed. Every row links into VS Code's own views (Git
graph, diff and multi-diff editors, Explorer, Source Control) instead of copying them.

<!-- Screenshot placeholder: the Sessions panel (left), a chat tab and the Session Info panel (right). -->

## Features

- **Sessions panel** (primary side bar): every session with its state (running, needs you, new result,
  stopped, disconnected), harness, model, mode and usage. Click a session to select it, double-click to open
  its chat. You can pin, archive, group, filter and rename sessions.
  <!-- Screenshot placeholder: Sessions panel with groups and status icons. -->
- **Session Info panel** (secondary side bar): the selected session's branch and base, plans, modified files
  and subagents. Click a file for its diff against the merge-base. You can drill into a subagent that works in
  its own worktree.
  <!-- Screenshot placeholder: Session Info panel with a plan and modified files. -->
- **Chat tab per session**: a rendered transcript with tool calls, diffs, terminal output, plans and
  messages between subagents. It has a prompt box with slash commands and `@` file attachments, and
  permission and question cards. Subagent tabs are read-only.
  <!-- GIF placeholder: prompting a session and answering a permission card. -->
- **New Session**: a form with every option on one page: harness, start options, folder, optionally a
  **new git worktree** on its own branch, a title (default: the folder name; the agent never changes it)
  and a first prompt. **New Session from This One…** on a closed
  session opens the form prefilled and replaces it (the old one is archived). **Clean Up Worktrees** removes
  only the worktrees this extension created, and asks before touching uncommitted changes.
- **Attention signals**: a badge on the Sessions view, a status bar summary (`3 running · 1 needs you`) and
  notifications when a session needs your input.
- **Survives a window reload**: sessions reconnect through ACP `session/resume` or `session/load`. Agents
  that cannot do either keep a read-only transcript from a local cache. **Import Sessions from Harness…**
  adopts sessions you started elsewhere, for example in a terminal.
- **Protocol log** per agent process, with secrets redacted.

Requires VS Code 1.106 or later and a **trusted workspace**. The extension launches agent processes, so it
does nothing in Restricted Mode.

## Harness setup

The built-in harnesses are resolved from the [ACP Registry](https://agentclientprotocol.com). The extension
downloads or launches the registry's distribution (`npx` package or a checksum-verified binary) the first
time you use it. Each agent authenticates in its own way. The first session shows a picker with the agent's
login methods.

| Harness | ID | Distribution | Sign-in |
| --- | --- | --- | --- |
| Claude Agent | `claude-agent` | `npx @agentclientprotocol/claude-agent-acp` | Login methods offered by the agent run in a VS Code terminal |
| Codex | `codex` | `npx @agentclientprotocol/codex-acp` | Login methods offered by the agent, handled over ACP |
| Antigravity | `antigravity` | Registry binary (`antigravity-acp`) | Over ACP; an existing Antigravity login is reused |

`npx` harnesses need Node.js on your `PATH`. Run **SolisCode AI Coder: Show Harnesses** to see what each
harness resolves to.

### Custom and local-model harnesses

Add any ACP agent, or override a built-in one, with `soliscodeAiCoder.harnesses`:

```jsonc
"soliscodeAiCoder.harnesses": [
  {
    "id": "my-agent",
    "displayName": "My Agent",
    "command": "/usr/local/bin/my-agent",
    "args": ["--acp"],
    "env": { "MY_AGENT_TOKEN": "${env:MY_AGENT_TOKEN}" }
  }
]
```

Commands run without a shell. `args` and `env` support `${env:NAME}`, `${userHome}`, `${workspaceFolder}` and
`${cwd}`.

### Session start options

Each harness entry can set what its new sessions start with, and named presets to pick in **New Session**
(field "Start options"):

```jsonc
"soliscodeAiCoder.harnesses": [
  {
    "id": "claude-agent",
    "startOptions": { "configOptions": { "mode": "default" } },
    "presets": [
      {
        "id": "plan-sonnet",
        "label": "Plan with Sonnet",
        "configOptions": { "mode": "plan", "model": "sonnet" },
        "startupCommands": ["/context"]
      }
    ]
  }
]
```

- `configOptions`: initial config options by ID (mode, model, effort, …), in order. Sent with `session/new` when
  the agent supports it, else set right after the session starts. Options the agent does not have are skipped.
- `meta`: agent-specific `_meta` for `session/new`, `session/load` and `session/resume`, passed through unchanged
  (Claude Agent: `{ "claudeCode": { "options": { … } } }`).
- `startupCommands`: prompts or slash commands sent before the initial prompt. With
  `{ "text": "…", "rerunOnReconnect": true }` a command is sent again after the session reconnects.

A preset adds to `startOptions`: its options and `meta` win, its commands run after the defaults'. Claude Agent has a
built-in **Remote Control** preset (`/remote-control`, sent again after a reconnect); a preset with the id
`remote-control` replaces it.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `soliscodeAiCoder.harnesses` | `[]` | Override built-in harnesses or add custom command harnesses |
| `soliscodeAiCoder.registryUrl` | ACP Registry v1 | Registry JSON used to resolve the built-in harnesses |
| `soliscodeAiCoder.experimental.protocolV2` | `false` | Request ACP v2 (preview); falls back to v1 |
| `soliscodeAiCoder.reconnectOnStartup` | `true` | Reconnect non-archived sessions when the window opens; otherwise on first Open Chat |
| `soliscodeAiCoder.reconnectConcurrency` | `3` | Agent processes launched at the same time while reconnecting |
| `soliscodeAiCoder.transcript.cacheItems` | `500` | Chat items cached per session for agents that cannot replay history (`0` = off) |
| `soliscodeAiCoder.transcript.maxTerminalOutput` | `1048576` | Terminal output kept per tool call, in characters; the start is dropped |
| `soliscodeAiCoder.log.level` | `info` | Protocol log detail: `off`, `info` or `trace` |
| `soliscodeAiCoder.doubleClickMs` | `400` | Double-click interval in the panels |
| `soliscodeAiCoder.modifiedFiles.defaultView` | `agent` | Modified Files shows the agent's files or all branch changes |
| `soliscodeAiCoder.worktrees.location` | `${repoParent}/${repoName}.worktrees` | Where New Session creates worktrees |
| `soliscodeAiCoder.notifications` | `whenUnfocused` | When to notify that a session needs you: `always`, `whenUnfocused`, `never` |
| `soliscodeAiCoder.notifyOnTurnEnd` | `false` | Also notify when a turn ends while its chat is not visible |

## Privacy

- **No telemetry.** The extension collects and sends nothing.
- It talks only to the agent processes you start. It also fetches the public ACP Registry JSON, at most once
  a day, and the harness downloads that registry lists. What an agent sends to its own service is up to that
  agent.
- Session records and a bounded transcript cache stay in VS Code's workspace storage on your machine.
- The protocol log redacts environment values and secret-looking fields.
- Permission requests are never approved automatically. File requests from agents are limited to the
  session's working directories.

## Development

- `npm run build` | `npm run watch` | `npm test` | `npm run package`
- `npm run check` (format, types, lint, architecture, unused code, Markdown, spelling) and `npm run check:full`
  (`check`, tests, the packaging gate and the VSIX smoke test).
- F5 launches the Extension Development Host. In development mode the `SolisCode AI Coder: Dev: …` commands
  start a session with any harness and send prompts.
- Design and status: [`docs/specs/00-overview.md`](docs/specs/00-overview.md), [`docs/STATUS.md`](docs/STATUS.md),
  [`docs/ROADMAP.md`](docs/ROADMAP.md).

## License

[MIT](LICENSE) © 2026 the SolisCode AI Coder contributors. Bundled third-party packages and their
licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
