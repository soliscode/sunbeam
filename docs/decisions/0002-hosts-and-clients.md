# 0002: Headless core with embedded and server hosts

- **Status:** Accepted, 2026-12-31
- **Issue:** #396 (roadmap task 0.2)
- **Roadmap:** #318, sections 3.1 to 3.4 and 3.11; decisions "agreed in discussion" in section 10
- **Replaces:** overview decision D10's deferral of an "out-of-process agent host" (the overview is updated in 0.7,
  #402). Takes over the design notes of #68.

## Context

Today the extension is the session manager. It starts the agents as subprocesses of the VS Code extension host, keeps
sessions in `SessionStore` and `SessionService`, and stores records in `workspaceState`. When the window reloads or
VS Code quits, `deactivate()` stops every agent, and the next window resumes the sessions through `session/resume` or
`session/load`. A running turn is lost.

The roadmap adds a per-user server, `sunbeamd`, that owns sessions so they survive reloads and exits, and that phones,
a CLI and third-party clients can connect to. Users who never install the server must keep everything they have
today, and the extension must not turn into two products: one that talks to agents directly and one that talks to a
server.

Much of the code is already separate from VS Code. `src/model/` has no `vscode` imports at all. In `src/acp/` only
`ConnectionManager.ts`, `QuickPickInteractionBroker.ts`, `VscodeFileAccess.ts` and `authentication.ts` import
`vscode`. Several seams already exist: the `InteractionBroker` and file-access interfaces, and the `Vscode*`
adapters behind the MCP tools.

## Decision

### 1. One headless core, two hosts

The **core** (`packages/core`, record 0001) holds everything that isn't UI:

- ACP connections and the v1/v2 protocol adapters.
- `SessionStore` and `SessionService`.
- The client handlers: `fs/*`, `terminal/*`, permissions, elicitations, `mcp/message`.
- Harness registry and launch specs.
- Worktrees, modified-file tracking and git-derived state.
- Attention state.
- The prompt library and the prompt queue.
- Delegation, temporary sessions, quota, transcript search and turn summaries.
- The core-hosted tools of the Sunbeam MCP server (config, delegation, prompts; task 2.4).
- The **protocol host** that serves all of this to clients (3.3).

The core has no `vscode` imports, enforced by the architecture check (2.1).

Two **hosts** run the same core:

- **Embedded host:** the core runs inside the VS Code extension host, as today. It lives as long as the window, and
  its agents stop on reload and are resumed. This is a **permanent, first-class mode**, not a fallback: it is all a
  Marketplace-only user ever needs.
- **Server host (`sunbeamd`):** the core runs in a per-user process that outlives windows and VS Code.

Neither host has features of its own in the core. Everything that differs between them is behind an interface (§3)
with one implementation per host.

### 2. The extension is an ordinary client

- **The extension UI talks only to the client SDK**, over the in-memory transport in embedded mode and over a
  socket, named pipe or WebSocket in server mode. Only the transport differs; the UI code is the same in both modes.
- **Architecture rule (3.5):** UI code in `apps/vscode` must not import the core. Only the embedded-host bootstrap
  may.
- **No private channel.** If the extension needs something from the core, it goes into the public protocol, which
  is open to every other client. Experimental additions use the protocol's vendor namespace (`_meta`, `_x.*`; the
  protocol spec in 0.3, #397, defines it) until they are stable.
- **No shortcuts in memory.** The in-memory transport passes objects without JSON encoding, for speed. A test-only
  setting forces full encode/decode, so the tests catch data that wouldn't survive a real transport.

### 3. One interface per concern, a permanent implementation per host

| Concern | Core interface (working name) | Embedded host | Server host | Task |
| --- | --- | --- | --- | --- |
| Session records, transcripts | `SessionPersistence` | `workspaceState` / `globalState` and the transcript cache files | SQLite (O8) | 2.2, 4.2 |
| Prompt queue (owned by the core, #316) | part of `SessionPersistence` | `workspaceState` | SQLite, shown to every client | 2.3, 4.2 |
| Pending interactions (permissions, elicitations) | core-owned; saved through `SessionPersistence` | delivered to the extension over the in-memory transport | delivered to every `interactive` client | 2.2, 3.3 |
| Config catalogs (harnesses, presets, MCP servers, prompts) | `ConfigSource` | each catalog where it is today: harnesses with their presets, and MCP servers from `sunbeam.mcpServers`, in VS Code settings (Settings Sync, `settings.json`), at user and workspace level; the user prompt library in `globalState`, synced through `setKeysForSync`; managed MCP servers in `globalState`, machine-local and never in a settings file; repository MCP servers in `.mcp.json` and repository prompts in `.sunbeam/prompts/`, with the user's `.mcp.json` approvals (`sunbeam.mcpJsonApprovals`) in `globalState` | server config store. On first connect it imports the user-level settings, both `globalState` catalogs and the `.mcp.json` approvals, keeping managed MCP servers machine-local. Workspace-level settings stay with their workspace and are never copied into the per-user store (how the server applies them: 0.5). `.mcp.json` and repository prompts are read from the folder, not imported | 2.5, 4.11 (0.5) |
| Managed settings | a read-only layer inside `ConfigSource` | managed file over VS Code settings | managed file over the server store | (0.5) |
| Secrets | `SecretStore` | VS Code `SecretStorage` (the tokens of MCP servers that sign in with OAuth, #388) | OS keychain (Keychain, Credential Manager, libsecret) | 2.2 |
| Remembered sign-in methods (method IDs only, not secret) | part of `SessionPersistence` | `globalState`, as today | SQLite, imported on first connect. As today, the remembered method is tried first, and the user is asked only when the agent no longer offers it or sign-in fails | 2.2, 4.11 |
| Trust | `TrustPolicy` | VS Code workspace trust | server trust registry; a trusted window registers its folders | 4.4 (0.4) |
| File access (`fs/*`) | `FileAccess` | `vscode.workspace.fs`; reads prefer open editor buffers, writes to open documents go through `WorkspaceEdit` and are then saved | reads and writes of files open in an attached `ide` client's editor go through that client, which saves before it reports a write as done (§8, IDE routing); everything else, and everything when no `ide` client matches, through Node `fs` within the session's roots | 2.2, 4.6 |
| Git | `GitProvider` | built-in Git extension API | git CLI | 2.2 |
| IDE tools (`ide/`, `browser/`, `ui/`), editor buffers | `IdeBridge` | direct in-process calls | routed to an attached `ide` client | 2.4, 4.6 |
| Agent processes and their environment | `ProcessHost` | child processes of the extension host, with its environment | process groups / Job Objects, login-shell environment, keep-awake | 4.3 |
| Logs, ACP traffic log | `LogSink` | Output channels | log files, readable by clients | 2.2 |

The names are working names; the tasks that introduce the interfaces may change them. Each implementation is
permanent: none of them is a shim that goes away once the server exists.

### 4. Lifetime

- **Embedded:** as today. The core starts with the window, stops its agents on reload or exit, and resumes the
  sessions afterwards (`session/resume` / `session/load`).
- **Server:** per OS user, one instance (lockfile, 4.1). It survives window reloads and VS Code exits.
  - **Started on demand by a client** (the extension in `auto` or `required`): the server exits after it has been idle
    for a while, meaning no attached clients, no running turns, no pending interactions and no queued prompts. The
    timeout is configurable (4.1). Pending approvals keep it alive, because they wait with no time limit (protocol
    spec, 0.3).
  - **Supervised by the desktop app or a service unit** (E5, E8): no idle shutdown.
  - **Crash, restart, update:** sessions reopen idle, interrupted work is marked, and updates wait for idle (roadmap
    §3.3; specified in 0.3, built in 4.2, 4.12 and 5.8).

### 5. Mode selection: `sunbeam.server.mode`, default `auto`

| Mode | Server installed and compatible | Server not installed | Installed but incompatible |
| --- | --- | --- | --- |
| `off` | not used; embedded host | embedded host | embedded host |
| `auto` (default) | start it if not running, attach; server mode | embedded host and a one-time "Install Sunbeam Server" hint | embedded host and an "Update Sunbeam Server" prompt |
| `required` | server mode | error with an install action | error with an update action |

- **First connect** to a server offers to import the VS Code catalogs (user-level settings and `globalState`), the
  `.mcp.json` approvals and the remembered sign-in methods (§3; 0.5, 4.11).
- **A window can use both hosts at once** (user decision, #396). The client side holds up to two connections, one to
  the server and one to the window's own embedded host, and the UI merges their sessions. Every session is known by
  its host and its session ID, and every action goes to the host that owns the session. The embedded host is created
  only when it's needed: in `off` mode, in `auto` without a usable server, when the server is unreachable, **when
  the workspace has stored embedded sessions** (sessions from before the server was installed, or created while it
  was unreachable), for moves (4.10) and for recovery (4.12).
- **Where new sessions go:** to the server whenever it is reachable in `auto` or `required`. To the embedded host in
  `off`, and in `auto` while the server is not installed, incompatible or unreachable.
- **Server unreachable** (`auto`): its sessions show as disconnected and **the embedded host never starts a copy of
  them**. It takes new sessions and keeps running the embedded sessions it already has. The extension keeps
  retrying. When the server is back, its sessions reattach (resume within a run, or a fresh snapshot after a
  restart). Sessions created in the embedded host meanwhile stay there until the user moves them (4.10).
- **Server unreachable** (`required`): no new sessions; an error with Retry and Start Server.
- **Stored embedded sessions** always come back in the embedded host, in every mode: they show and resume as today,
  and the user can move them to the server (4.10). `required` only stops *new* sessions from going to the embedded
  host; it never hides or drops existing ones. The mode controls only the sessions a user starts; restoring a stored
  embedded session is always allowed, even when the restore itself has to call ACP `session/new`.
- **Server gone for good:** once its agents are confirmed stopped, the user can open its sessions in embedded mode
  (4.12).

### 6. What a window shows

- **In server mode, a window shows the sessions started from its workspace** (user decision, #396). When the
  extension creates a session, it gives the server a workspace key: the workspace file if there is one, otherwise
  the window's folders. The protocol spec (0.3) defines the key. The session keeps that key, so a session in a
  worktree outside the workspace folders still shows in the window that started it, as with `workspaceState` today.
  - **A window with no folder** uses a key generated for that window and kept in its `workspaceState`, so such windows
    never share a key or see each other's sessions.
  - **Any client may give a key** when it creates a session. A session with a key is treated the same whichever
    client started it: it shows in the window with that key, and its IDE calls are routed by the key first (§8).
  - **A session without a key** (the CLI or a phone gave none) shows in no window's list, only in the dashboard
    (4.8). Its IDE calls use only the folder rule (§8, IDE routing).
- **The dashboard across workspaces** (#75, 4.8) shows every session of the server, with an action to open the
  workspace a session belongs to. When there is none to open (no key, or the generated key of a window with no
  folder that has since closed), the action opens the session's working directory.
- **In embedded mode**, as today: the window's own sessions. The dashboard shows the last known state of other
  windows' sessions (the embedded version of a server-only feature, §7).
- **While the server is unreachable, its sessions show their last known state, read-only** (user decision, #396).
  The extension keeps the last snapshot of the server sessions it shows, in the same stores as today's embedded
  sessions but **apart from them**: the records under their own `workspaceState` key, and the transcripts in their
  own subfolder of the transcript cache under the workspace storage folder, bounded by
  `sunbeam.transcript.cacheItems`. A window with no folder has no workspace storage folder (today's cache falls back
  to the global storage folder, shared by all such windows), so there the subfolder is also named by the window's
  generated key, and one window's cache pruning can't delete another's transcripts. The embedded host never reads
  that key or folder, so it can't resume a server session, and a moved or recovered session, which keeps its ACP
  session ID, can't overwrite the other host's transcript. They appear as disconnected. Their chats open from the
  cache, and actions that need the server (prompt, cancel, settings, answers) are disabled with
  "Sunbeam Server is unreachable" and Retry / Start Server.
- **Where a session runs** shows in its tooltip and in Session Info ("Runs in: this window" or "Runs in: Sunbeam
  Server") whenever the window uses both hosts. Rows add no marker when only one host is in use.

### 7. Parity rule and server-only features

Every feature works in both modes, except for this list of server-only features:

- Sessions survive a window reload and a VS Code exit (#68).
- A live dashboard across windows (#75). Embedded mode keeps a "last known state" version.
- Remote access, the mobile apps and third-party clients.
- Headless service mode (8.1).

In embedded mode these features show as unavailable, with an "Install Sunbeam Server" action. Adding a feature to
the list needs a new decision record. The conformance suite and the integration tests run against both hosts (3.7),
which keeps everything else equal.

### 8. Clients: roles and capabilities

A client declares **roles** in `hello`; the server grants **scopes** (security spec, 0.4, #398). A role is what a
client can do; a scope is what it is allowed to do. A role without the matching scope is accepted, and the client is
told which commands it can't use. The exception is `ide`, which is not granted at all without `approve` (below).

| Role | The client... | Needs scope |
| --- | --- | --- |
| `viewer` | receives snapshots and events | `read` |
| `interactive` | is offered permission requests and elicitations, and can answer them | `approve` to answer, to change or start with settings that can affect permissions, and to create "always allow" rules; `prompt` to prompt, steer, cancel and change the allowlisted settings (below) |
| `ide` | serves editor buffers, diagnostics, `open_file`, selection context and browser tools for the sessions routed to it | `approve`; local transports only |
| `notifications` | registers a push token for attention events | `read` |

- **Settings and the permission mode:** `prompt` covers only an **allowlist** of settings: config options of
  category `model`, `model_config`, `thought_level` or `speed`. Everything else needs `approve`, because otherwise a
  client holding only the token could run a session in a mode that never asks. ACP accepts any category string, and
  agents send categories of their own (Codex sends `collaboration_mode`), so a category outside the list can't be
  assumed harmless. `approve` is needed for:
  - changing the permission mode (ACP `session/set_mode`) or any config option outside the allowlist: category
    `mode`, `other`, a custom or unknown category, or none;
  - creating a session with anything beyond the allowlist: a permission mode other than the harness default, an
    initial config option outside the allowlist or one whose category the server doesn't know yet (`session/new`
    takes bare IDs, and the agent reports categories only in its answer), preset `_meta` or startup commands. The
    server may instead start such a session with defaults and apply only the allowlisted options once the agent has
    reported their categories;
  - a prompt that the core turns into a settings change (a `/mode` or `/model` command during a turn, #56): it is
    checked like the config change it becomes, not like a prompt;
  - creating an "always allow" rule.

  The security spec (0.4, #398) lists the commands under each scope.
- **`ide` needs `approve`.** An `ide` client serves file reads, writes and tool calls for the agents of the
  sessions routed to it, so it could feed agents forged file contents and diagnostics. The role is therefore honored
  only for a client that holds `approve`, which only a client the user has paired or confirmed for it can (0.4).
  Pairing a client with `read` or `prompt` alone never lets it serve `ide`. A client that declares `ide` without
  `approve` keeps its other roles (with the scopes it has), only `ide` is withheld, and nothing is routed to it.
- **IDE routing:** IDE tool calls for a session go, in this order, to:
  1. the attached `ide` client with the session's workspace key (§6), normally the window that started it;
  2. otherwise, an attached `ide` client whose workspace contains the session's working directory.

  Sessions in worktrees outside the workspace folders reach their window through the first rule. With no matching
  client attached, IDE-only tools (diagnostics, `open_file`, selection, browser) answer "no IDE attached" (4.6).
- **File requests follow the file, not the session.** An `fs` read or write goes to the attached `ide` client that
  has the file open in its editor: first the session's routed client, then any other attached `ide` client. That
  client reads the buffer (unsaved changes included) or writes through `WorkspaceEdit`, keeping undo, and saves
  before it reports the write as done, because the agent's next command reads the disk. A file open in no attached
  editor, or any file when no `ide` client is attached, is read and written through the server's own file system,
  within the session's roots (cwd and `additionalDirectories`). Agents keep working after the last window closes.
- **The embedded host's `ide` client** is always its own window.
- **The embedded host's own client** is the window that runs it: it has every role and every scope. Trust there is
  VS Code's workspace trust, as today.
- **Clients with these roles:**
  - The VS Code extension: `ide`, `interactive`, `viewer`.
  - The mobile apps: `interactive`, `notifications`, `viewer`.
  - The CLI and the web test client: `interactive`, `viewer`.
  - The IntelliJ IDEA and Eclipse plugins (3.11): `ide`, `interactive`, `viewer`. Without an installed server they
    start `sunbeamd --private --stdio` (4.13), their equivalent of the embedded host.

### 9. Server independence

The server is a product of its own, not a backend of the extension:

1. **Every frontend is a peer** and uses the same public protocol (§2): through the TypeScript client SDK, or through
   a client generated from the protocol's JSON Schema (the JVM client library for the IDE plugins, 3.11).
2. **The protocol is public and versioned:** JSON-RPC 2.0 through `vscode-jsonrpc`, JSON Schema and generated docs,
   semantic versioning, capability negotiation, and support for at least the previous minor version (0.3, 3.1, 3.6).
3. **ACP types are reused** for content blocks, tool calls, plans, permission options and config options. Sunbeam
   adds multi-session management, derived state, catalogs, trust and devices.
4. **Diffs are data:** the server serves merge-base contents and patches. VS Code keeps its native diff editor
   (`sunbeam-edit:` documents read from the server), and other clients render the same data (4.7).
5. **Third-party clients prove it from day one:** the `sunbeam` CLI (4.9) and the web test client (6.6) use only the
   public SDK, and the conformance suite (3.4) runs against both hosts.

### 10. Remote development windows

A host runs where the extension host runs. In a Remote-SSH, WSL, dev container or Codespaces window the extension
runs on the remote machine, so its embedded host and the server it looks for are there too. A server installed on
the user's laptop is not used by such a window. The server artifact without the desktop app (`sunbeam-server`,
roadmap §5) covers those machines.

## Alternatives considered

- **Server only, no embedded host.** Rejected: users who install only from the Marketplace would lose everything, and
  the server would become a required install for a VS Code extension.
- **Embedded host as a temporary fallback.** Rejected: it would rot. A permanent mode keeps its tests and its users.
- **Two code paths in the extension**, one direct and one through the server. Rejected: every feature would be built
  twice and drift; a single client over two transports keeps one path.
- **The embedded host in a child process** (a private `sunbeamd`, as the IDE plugins do). Rejected for VS Code:
  settings, secrets, workspace trust, the Git API and editor buffers would all cross a process boundary, with no
  benefit over today's in-process core. Agents already run in their own processes, so a crash in one doesn't take
  the core down. The JVM plugins use a child process only because they can't load the TypeScript core.
- **One host per window** (no mixing). Rejected (user decision, #396): work would stop whenever the server is
  unreachable, and moving and recovering sessions (4.10, 4.12) would need a separate switch.
- **Sessions shown by folder** (working directory inside the window's folders) or **every session in every window.**
  Rejected (user decision, #396): sessions in worktrees next to the repository, the default worktree location, would
  disappear from the window that started them, or every window would be cluttered.
- **A placeholder row for an unreachable server** instead of the last known state. Rejected (user decision, #396):
  the user would lose sight of what was running.

## Consequences

- **E2 (core extraction)** introduces the interfaces in §3 with their VS Code implementations. The current seams
  (`InteractionBroker`, `VscodeFileAccess`, the `Vscode*` MCP adapters) are the starting points.
- **The client SDK (3.2) and the extension (3.5, 4.5)** handle two connections at once: sessions keyed by host, the
  merged session list, actions routed by host, the last-known cache for server sessions, and the Retry / Start Server
  actions.
- **The protocol spec (0.3, #397)** defines the workspace key on session creation and in snapshots, the roles in
  `hello`, and the vendor namespace.
- **The security spec (0.4, #398)** maps the scopes to commands (the `prompt` settings allowlist; everything else,
  session creation beyond the allowlist, settings commands in prompts and "always allow" rules under `approve`),
  covers how a role without its scope is reported, and specifies how `ide` is tied to `approve` and limited to local
  transports.
- **4.1** implements the idle-shutdown rule in §4. **4.5** implements the mode table in §5 and the display rules in
  §6, and takes over #68's acceptance criteria.
- The overview (D10, §4, §8 Persistence) is updated in 0.7 (#402).

## Follow-up

- 0.3 (#397): the workspace key's exact form (paths or URIs, how a renamed or moved workspace is matched, the
  generated key of a window with no folder), and how the CLI finds a key for the folder it runs in.
- 0.5 (#399): how the server applies workspace-level settings (`sunbeam.harnesses`, `sunbeam.mcpServers` in
  `.vscode/settings.json`) to the sessions of that workspace.
- 4.6: how `ide` clients tell the server which files are open in their editors (pushed list or per-request answer).
- 0.4 (#398): what the user sees when a local client asks for `approve` or `ide`, and whether a VS Code window
  confirmed once stays confirmed across reloads; how a trusted window registers its folders in the trust registry.
- 4.5 (#68): the retry schedule for an unreachable server, and the exact text of the unreachable states.
