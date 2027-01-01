# Sunbeam protocol v1

- **Status:** Draft for review, 2026-12-31
- **Issue:** #397 (roadmap task 0.3)
- **Builds on:** roadmap #318 §3.3–§3.5; decision record [0002](../decisions/0002-hosts-and-clients.md) (hosts,
  clients, roles, workspace key); #315 (unique interaction IDs); #316 (saved prompt queue)
- **Used by:** 3.1 (zod schemas, JSON Schema export), 3.2 (client SDK), 3.3 (protocol host), 3.4 (conformance suite),
  3.6 (generated docs)
- **Not in this spec:** authentication, scopes per command and pairing (security spec, 0.4, #398); catalog entries and
  their editing (config ownership spec, 0.5, #399). Their places in the protocol are reserved here (§4.3, §8.14).

The Sunbeam protocol is how every frontend (the VS Code extension, the `sunbeam` CLI, the web test client, the
mobile apps, the IDE plugins and third-party clients) talks to a host that runs the Sunbeam core: the embedded host
inside a VS Code window or the per-user server, `sunbeamd`. The same messages travel over every transport. A client
never talks to an ACP agent directly; the host does, and reports what happens in the shapes below.

Words in **MUST**, **SHOULD** and **MAY** follow RFC 2119.

## 1. Transport and encoding

- **JSON-RPC 2.0**, implemented with `vscode-jsonrpc` on both sides (10.0.2 at the time of writing). Never hand-rolled.
  JSON-RPC batches are not used.
- **Transports:**

  | Transport | Used by | Framing |
  | --- | --- | --- |
  | In-memory | the extension and its embedded host | objects passed as they are, no JSON encoding. A test-only setting forces full encode/decode (record 0002 §2) |
  | Unix domain socket / Windows named pipe | local clients of `sunbeamd` | `vscode-jsonrpc` stream framing: `Content-Length: N\r\n\r\n` headers, UTF-8 |
  | stdio | `sunbeamd --private --stdio` (IDE plugins, 4.13) | same as the socket |
  | WebSocket (localhost, and inside the encrypted relay channel, E6) | web test client, remote clients | one JSON-RPC message per WebSocket **message** (RFC 6455 §5.4: a text message, reassembled from however many frames carry it), no headers. `vscode-jsonrpc` has no WebSocket reader or writer; the SDK provides one on `AbstractMessageReader` / `AbstractMessageWriter` (3.2) |

- **Liveness:** on socket, pipe and WebSocket transports the host sends the request `ping` (params `{}`, result `{}`)
  when the connection has been quiet for 30 s, and closes a connection that leaves two pings unanswered. The client
  MAY ping the host the same way. The in-memory and stdio transports don't ping.
- **Message size:** a host MUST accept messages up to 16 MiB and MAY refuse larger ones (error `-32600`). Nothing the
  protocol defines needs more:
  - Requests that return data that can grow (file contents, patches, transcript pages, terminal output, long texts,
    snapshots) take a byte budget and say when they cut, so a client fetches the rest with further requests.
  - Binary data larger than 64 KiB never travels inline in snapshots, events, transcript items, interactions or
    queued prompts: it is a **blob** (§1.1).
  - Every transcript item and interaction in a message is bounded (§6.2, **bounded objects**).
- **Reading in parts.** Every ranged read (`blob/read`, `text/read`, `files/read`, `files/patch`, `files/lastEdit`,
  `terminal/output`, `ide/readFile`) takes `offset` and `length` in bytes and answers with `start`, `end` and
  `size`: the data covers `[start, end)`, the next read starts at `end`, and there is more when `end < size`. For
  text, a host moves an `offset` that falls inside a character forward to the next character boundary (so `start`
  may be greater than `offset`) and ends `end` on a boundary, so a chunk can be up to 3 bytes shorter than `length`.
- **Values:**
  - Times: ISO 8601 strings in UTC with milliseconds (`2026-12-31T14:46:52.123Z`).
  - Paths: absolute paths in the host machine's native form. The protocol never uses `file:` URIs for paths.
  - Binary data: base64 strings without a `data:` prefix, with a separate `mimeType`.
  - Sizes and offsets of text and binary data count **bytes** (of the UTF-8 encoding for text). A range of text
    always starts and ends on a code point boundary.
  - IDs minted by the host (sessions, interactions, transcript items, runs, blobs) are opaque strings; clients compare
    them only for equality.
  - An omitted optional field and `null` mean the same thing, except in patches (§5.3), where `null` clears a value.
- **Unknown input is tolerated.** A receiver MUST ignore object fields it doesn't know, MUST keep and show in a
  generic way (or skip) enum values, union variants, event types and content types it doesn't know, and MUST NOT fail
  the whole message because of them. This mirrors the ACP v2 rule for open enums, and the core's rule for unknown ACP
  updates (logged and ignored, never thrown).
- **Cancellation:** `$/cancelRequest` (from `vscode-jsonrpc`) is honored for long requests (transcript pages, file
  reads, search, `ide/*`). A cancelled request answers with `-32800`.

### 1.1 Blobs

Large binary data (images in prompts and transcripts, files an agent sends) is stored by the host and referenced by
ID:

- **In content:** an ACP `image`, `audio` or `resource` block whose data would be larger than 64 KiB travels as a
  `resource_link` block with `uri: "sunbeam-blob:<blobId>"`, its `name`, `mimeType` and `size`, and
  `_meta["dev.sunbeam/blob"]` holding what the host needs to rebuild the original block when it talks to the agent:

  ```ts
  interface BlobStandIn {
    type: 'image' | 'audio' | 'resource';   // the block it stands for
    uri?: string;                           // the original block's uri (required for 'resource': ACP requires it)
    encoding?: 'text' | 'blob';             // 'resource': TextResourceContents or BlobResourceContents
    annotations?: unknown;                  // the original block's annotations, if any
  }
  ```

  A text resource is stored as the UTF-8 bytes of its `text`.
- `blob/read` — `{blobId, offset?: number, length?: number}` (default and maximum length 4 MiB) → `{data: string;
  start: number; end: number; size: number; mimeType: string}`. Scope `read`.
- `blob/write` — `{blobId?: string, mimeType: string, offset: number, data: string, final: boolean}` → `{blobId}`.
  The first call (offset 0, no `blobId`) creates the blob; each call appends at most 4 MiB at `offset`; `final`
  closes it. A client sends images this way before it refers to them in `session/prompt`. Scope `prompt`.
- Blobs live as long as something on the host refers to them (a transcript item, an interaction, a queued or
  returned prompt, the record of a sent prompt). An unreferenced blob is dropped after one hour.
- **Blobs don't follow prompts into a client's draft.** A client that takes prompts into its composer (`queue/claim`,
  `queue/take`, §7.6) reads their blobs with `blob/read` and keeps the data itself **before** it calls `queue/ack`;
  when the user sends the draft, it writes them again with `blob/write`.

## 2. ACP types reused

Content, tool calls, plans, permission requests, config options and elicitations travel in ACP's own shapes, so a
client that renders ACP renders Sunbeam (roadmap §3.4).

- **Version:** the protocol uses the **ACP v2 schema** types of `@agentclientprotocol/sdk` (2.13.2 at the time of
  writing), through the package's public exports: the TypeScript types of `@agentclientprotocol/sdk/experimental/v2`
  and the JSON Schema `@agentclientprotocol/sdk/schema/v2/schema.json`. The protocol package (3.1) pins the SDK
  version; moving it to a newer ACP schema is a minor protocol change when it only adds fields or variants, and a
  major one otherwise.
- **Why v2, with v1 agents too:** v2 has open enums and unions (`_`-prefixed custom values, unknown variants), IDs on
  user messages, an idempotency key on prompts and modes as a config option. The core already reduces v1 and v2 to
  one model (its adapters); the protocol host maps that model to v2 shapes. For v1 agents:
  - **Modes:** a v1 `SessionModeState` becomes a config option of category `mode` whose choices are the modes;
    `session/setConfigOption` on it is sent to the agent as v1 `session/set_mode`.
  - **Permission requests:** a v1 `session/request_permission` becomes the v2 request: `title` is the tool call's
    title, and `subject` is `{type: "tool_call", toolCall}` (`acp.RequestPermissionSubject`).
  - **Tool calls:** a v1 `tool_call` becomes a `ToolCallUpdate` with every known field set.
  - **Diffs:** v1 `ToolCallContent` `{type: "diff", path, oldText?, newText}` becomes a v2 `Diff`:
    `changes: [{operation: oldText == null ? "add" : "modify", path}]`, `patch: {format: "git_patch", text}` computed by
    the host from the two texts, and the texts themselves in `_meta["dev.sunbeam/texts"] = {oldText, newText}` (for
    per-edit diffs in chat). Each text is a string, or, when it is over 64 KiB, a blob reference `{blobId: string,
    size: number}` holding its UTF-8 bytes (§1.1), so every tool call's diff keeps its own texts. A `patch` over
    64 KiB is a blob reference the same way (`_meta["dev.sunbeam/patch"]`), with `patch.text` left empty.
  - **Plans:** v1 `plan` becomes a `PlanUpdateContent` of type `items` with `planId` `__legacy`.
  - **Config options:** v1 `SessionConfigOption.id` is sent as `configId`.
  - **Sign-in methods:** a v1 `AuthMethod` `{id, name, description?}` becomes `{type: "agent", methodId: id, name,
    description}`; a v1 terminal method becomes `{type: "terminal", methodId, name, description, args, env}` with `env`
    turned from a record into `EnvVariable[]` (`{name, value}`).
  - **Commands:** a v1 `AvailableCommand` `{name, description, input?: {hint}}` becomes `{type: "command", name,
    description, input: input && {type: "text", hint}}`.
- **Types used, by their ACP v2 names:** `ContentBlock`, `ToolCallUpdate` (with `ToolCallContent`, `Diff`,
  `ToolCallLocation`, `ToolCallStatus`, `ToolKind`), `PlanUpdateContent` and `PlanEntry`, `RequestPermissionSubject`,
  `PermissionOption`, `SessionConfigOption`, `CreateElicitationRequest` and `CreateElicitationResponse`,
  `AuthMethod` and `EnvVariable`, `AvailableCommand` and `Cost`. Stop reasons are ACP's strings (v2
  `IdleStateUpdate.stopReason`: `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`, `error`, or
  `_`-prefixed custom values). Where this spec writes `acp.X`, it means ACP v2's type `X`. Sunbeam never adds fields
  at the root of an ACP type; its own data goes next to it (for example `shellChanges` on a `toolCall` transcript
  item, §6.3) or into `_meta` under `dev.sunbeam/…` keys.
- **Session IDs inside ACP data** (`subject.toolCall`, `session` tool call content, `sessionMessage` senders) are the
  agent's IDs. The host adds `_meta["dev.sunbeam/sessionId"]` with the Sunbeam session ID (§3) wherever it knows it.

## 3. Identity

| ID | Minted by | Form | Lifetime |
| --- | --- | --- | --- |
| `hostId` | host | UUID. The server keeps it in its store; an embedded host generates one per window and keeps it in `workspaceState` | as long as the store |
| `serverRunId` (`run`) | host | `run_` + a random ID (below) | one host process; new on every start |
| `seq` | host | integer ≥ 1, +1 per event | one run (§4.4) |
| `clientId` | client | UUID, kept across reconnects and reloads of the same client instance (a VS Code window keeps it in `workspaceState`; a phone in its app storage) | the client instance |
| `sessionId` | host | `ses_` + a random ID (below), for every session and subagent. The agent's own ID is `acpSessionId` (§5.2) | the conversation: kept when a session moves between hosts (4.10, 4.12) and saved in its record |
| `interactionId` | host | `int_` + a random ID (below); never a counter (#315) | forever: never reused, also across restarts |
| `promptId` | client | 1–128 characters of `[A-Za-z0-9_-]`, random (a UUID is fine); sent to v2 agents as `idempotencyKey` | the session (§7.6) |
| `requestId` | client | same form as `promptId` | 24 hours (§8.1) |
| `itemId` | host | opaque, unique within its session (e.g. `it_` + a number kept in the store) | the transcript (§6.3) |
| `blobId` | host | opaque | §1.1 |
| `workspaceKey` | client | §3.1 | the workspace |

- **Random IDs** (`run_`, `ses_`, `int_`) are 128 random bits written as 26 Crockford base32 characters (upper
  case), most significant first, as a ULID writes them: the first character is therefore `0`–`7`.
- **Sunbeam session IDs, not ACP IDs.** ACP session IDs are unique only within one agent, and a host runs several
  harnesses, so the protocol never uses them as keys. The host keeps the mapping from `sessionId` to
  `(harnessId, acpSessionId)`. Records from before the protocol (today's `SessionRecord.id` is the ACP ID) get a
  `sessionId` the first time the core loads them (E2), which is then saved with the record.
- **`acpSessionId` changes in one case only:** a session that was never prompted (`neverPrompted`) and is started
  fresh instead of resumed (#152, today's `startFresh`) gets a new ACP session from `session/new`. It keeps its
  `sessionId`; the new `acpSessionId` arrives as a `session.updated` patch, and a prompt that caused the fresh start
  goes to the new ACP session. Its `PromptResult` is the normal one.
- A client that holds connections to two hosts (record 0002 §5) identifies a session by `(hostId, sessionId)`.

### 3.1 Workspace key

The key tells which window a session belongs to (record 0002 §6). It is an opaque string to the host, compared only
for equality, at most 4096 characters. Clients build it with one rule, provided by the SDK (`workspaceKey()`):

| Window | Key |
| --- | --- |
| A saved multi-root workspace (a `.code-workspace` file) | `file:` + the workspace file's path |
| One or more folders, no workspace file (including an untitled multi-root workspace) | `folders:` + the JSON array of the folder paths, sorted by code point, e.g. `folders:["/Users/u/dev/app"]` |
| No folder | `window:` + a UUID generated for the window and kept in its `workspaceState` |
| The `sunbeam` CLI and other clients that run in a folder | `folders:` + the JSON array holding one path: the top folder of the git working tree that contains the current directory (`git rev-parse --show-toplevel`), or the current directory when it isn't inside a working tree (outside git, or in a bare repository). `--workspace <key or .code-workspace path>` overrides it |

- **Paths are normalized** before they go into a key: `fs.realpath.native` (symlinks resolved, on-disk case), no
  trailing separator except on a file-system root (`/`, `C:\`, `\\server\share\`), which keeps it. On Windows the
  drive letter is upper case.
- **The CLI's key** follows the working tree it runs in (user decision, #397): in a submodule that is the submodule's
  folder; in a linked worktree it is the worktree's folder, so such a session shows in a window that opened that
  worktree, and otherwise only in the dashboard. `--workspace` puts it in another window's list.
- **A renamed or moved workspace gets a new key.** Its earlier sessions keep the old key and show only in the
  dashboard (4.8), which offers to open their working directory. No re-keying in v1.
- A key is optional on `session/create`; a session without one shows in no window's list (record 0002 §6).

## 4. Connection lifecycle

### 4.1 `hello` → welcome

The first message a client sends MUST be the request `hello` (apart from the requests the security spec allows before
it, §4.3). Any other request before it fails with `NotInitialized`. A second `hello` on the same connection fails
with `InvalidState`.

```ts
// hello params
interface Hello {
  protocolVersion: string;              // "1.0": the newest minor version the client speaks (§9)
  minProtocolVersion?: string;          // the oldest minor version it speaks; default: protocolVersion
  client: {
    clientId: string;
    name: string;                       // shown to users: "VS Code — sunbeam", "Pixel 9"
    kind: 'vscode' | 'cli' | 'web' | 'mobile' | 'jetbrains' | 'eclipse' | string;
    version: string;                    // the client's own version
  };
  roles: Role[];                        // 'viewer' | 'interactive' | 'ide' | 'notifications' | string
  capabilities?: ClientCapabilities;    // §9.2
  auth?: unknown;                       // reserved: defined by the security spec (0.4)
  ide?: IdeHello;                       // required with role 'ide' (§8.13)
  resumeFrom?: { run: string; seq: number };
  subscriptions?: string[];             // sessionIds to resubscribe to on resume (§6.2)
  _meta?: Record<string, unknown>;
}

// hello result
interface Welcome {
  protocolVersion: string;              // the version both sides use on this connection
  host: {
    hostId: string;
    kind: 'embedded' | 'server';
    run: string;                        // serverRunId
    startedAt: string;
    version: string;                    // the core's version
  };
  capabilities: HostCapabilities;       // §9.2
  roles: Role[];                        // the roles granted
  withheldRoles?: { role: Role; reason: 'scope' | 'transport' | 'unknown' }[];
  scopes: Scope[];                      // granted: 'read' | 'prompt' | 'approve' | 'admin' | string (0.4)
  eventRetention: { events: number; seconds: number; bytes: number };   // §4.4
  resume: 'events' | 'snapshot' | 'none';   // what follows (§4.4); 'none' without the read scope
  snapshot?: Snapshot;                  // present when resume === 'snapshot'; its first page (§4.2)
  subscriptions?: { sessionId: string; status: 'resumed' | 'resubscribe' | 'unknown' }[];
  _meta?: Record<string, unknown>;
}
```

- **Roles and scopes** follow record 0002 §8: a role without its scope is granted, and the commands it can't use fail
  with `ScopeRequired`. `ide` is withheld (reason `scope`) when the client lacks `approve` or `read`, since without
  `read` nothing is routed to it, and (reason `transport`) on a remote transport; the client keeps its other roles.
  An unknown role is withheld with reason `unknown`. The embedded host grants its own window every role and every
  scope.
- **State needs `read`.** A connection without the `read` scope gets no snapshot (`resume: 'none'`), no events of
  any kind (live or resumed), no subscriptions and no `ide` routing; it can only call the methods its scopes allow
  and read their results. Which scopes a client holds, and whether one implies another, is the security spec's (0.4).
- **One connection per client instance.** A `hello` with a `clientId` that already has an open connection replaces
  that connection only when both are authenticated as the **same client** (the same paired device or confirmed local
  client, as the security spec defines it; in the embedded host, its own window). The host then closes the older
  connection and drops everything it held: subscriptions, `ide` registration and open documents. The new connection
  starts from its own `hello` (`subscriptions`, `ide`, `resumeFrom`), like any other. A `hello` that reuses the
  `clientId` of another authenticated client fails with `ClientIdInUse` and changes nothing.
- **Closing:** either side may close the transport. There is no goodbye message. The host keeps nothing per
  connection beyond the event buffer (§4.4), the audit record and unacknowledged prompt handoffs (§7.6).

### 4.2 Snapshot

```ts
interface Snapshot {
  seq: number;                          // the snapshot includes every state event up to and including seq
  sessions: SessionSummary[];           // every session and subagent of the host (§5.2)
  interactions: Interaction[];          // every interaction whose state is 'pending' (§7)
  harnesses: HarnessSummary[];          // §8.14
  prompts: PromptSummary[];             // library prompts a client can run (§8.14)
  server: ServerState;                  // §10
  more?: string;                        // cursor: further sessions of the same snapshot (below)
  _meta?: Record<string, unknown>;
}
```

- The snapshot holds no transcripts (§6) and no inline binary data (§1.1). It holds every session of the host, not
  only one workspace's; a window filters by `workspaceKey` itself (record 0002 §6). Its interactions are bounded
  like transcript items (§6.2).
- **Paged.** A snapshot message holds at most 4 MiB of JSON. When the sessions don't fit, the host puts the first
  ones (unarchived sessions first, then archived, each session before its subagents) into `sessions`, the rest of the
  snapshot (`interactions`, `harnesses`, `prompts`, `server`) in full, and a `more` cursor. `sync/snapshotPage`
  `{cursor}` returns `{sessions: SessionSummary[]; more?: string}`, all **as of the same `seq`**. The host keeps a
  cursor for at least 60 s after its last use; an expired one fails with `InvalidState`, and the client asks for a
  new snapshot. While pages are outstanding, the client buffers the events it receives and applies those with `seq`
  greater than the snapshot's once it has every page.
- **Pending interactions are always in it**, including those raised while no client was attached (§7.5).
- A client MAY ask for a fresh snapshot at any time with `sync/snapshot` (result: `Snapshot`), for example after a
  reducer bug. The client replaces its state with the snapshot and then drops **state events** with `seq` ≤ the
  snapshot's (§4.4, ordering). Transcript events are not affected: they are checked against the `seq` of the
  subscription or page (§6.2), since the snapshot has no transcripts.

### 4.3 Reserved for the security spec

- `hello.auth` and any challenge/response before `welcome` (0.4 may add a request `auth/…` that is allowed before
  `hello` completes), and what "authenticated as the same client" means (§4.1).
- The `Scope` values and which scope each method needs. Section 8 gives each method's scope as record 0002 §8 sets it;
  the security spec is authoritative and may change the column.
- Namespaces `pairing/*`, `devices/*`, `trust/*`, `audit/*` and `auth/*`.

### 4.4 Events, sequence numbers and resume

The host sends state changes as the notification `events`:

```ts
interface EventsParams {
  run: string;
  events: Event[];                      // in seq order, at least one
}
interface EventBase {
  seq: number;
  at: string;                           // when the host applied it
  type: string;                         // §5.3, §6.4, §7.5, §7.6, §8.14, §10
  _meta?: Record<string, unknown>;
}
```

- **`seq` is global to the run**: one counter for all sessions and all event types, +1 per event, never reused
  within a run, starting again at 1 with a new run. A client with `read` receives the subset it may see: every
  **state event** (§5.3, §7.5, §7.6, §8.14, §10), and **transcript events** (§6.4) only for the sessions it subscribed
  to. Gaps in the numbers a client sees are therefore normal and never mean loss: a connection is a reliable,
  ordered stream.
- **Batching:** the host MAY put several events into one `events` notification (it SHOULD batch streaming chunks, at
  most every 50 ms per session). It never splits one event.
- **Ordering:** a request's result is sent after the events that its effect caused, so a client that receives the
  result has already applied them.
- **Results that carry a `seq`** (`hello` with a snapshot, `sync/snapshot`, `session/subscribe`, `transcript/page`)
  are consistent at exactly that `seq`, and on the connection they sit **exactly there**: every event the client may
  see with a lower or equal `seq` is sent before the result, and every event with a greater `seq` after it. The host
  builds the result and queues it on the connection in one step, holding back later events until it is queued.
  (`sync/snapshotPage` results are as of the snapshot's `seq` and need no place in the stream, §4.2.)
- **Retention:** the host keeps the events of the current run in a buffer of at least the last 10,000 events and at
  least the last 10 minutes, whichever holds more, **within a byte limit** (at least 64 MiB of encoded events;
  streaming chunks count by their size). When the byte limit is reached it drops the oldest events even if the
  event and time minimums aren't met. It announces its real values in `welcome.eventRetention`. The buffer is in
  memory only; a restart starts a new run.
- **Resume** (`hello.resumeFrom = {run, seq}`):
  - Same run, and every event after `seq` still in the buffer: `welcome.resume = 'events'`; the host then sends the
    events after `seq` that the client may see (including transcript events for the `subscriptions` it resubscribes),
    then live events.
  - Different run, or any event after `seq` already dropped (by count, age or the byte limit): `welcome.resume =
    'snapshot'` with a full snapshot.
  - Each entry of `hello.subscriptions` is answered in `welcome.subscriptions`: `resumed` (its missed transcript
    events follow), `resubscribe` (the client calls `session/subscribe` again, §6.2; always the case after a
    snapshot) or `unknown` (no such session any more).
  - Without `read`: `resume: 'none'`, nothing is sent (§4.1).
- A client that never had a connection sends no `resumeFrom` and gets a snapshot.

## 5. Sessions

### 5.1 Nodes

Every top-level session and every subagent is a **node** with its own `sessionId` (today's `SessionLive` and
`SubagentNode`). Subagents have a `parentId`, at any depth. Updates for a subagent arrive under its own ID.

### 5.2 `SessionSummary`

What the Sessions panel, Session Info, the dashboard, the status bar and a phone's list need. Transcripts are not part
of it (§6).

```ts
interface SessionSummary {
  sessionId: string;                    // Sunbeam's (§3)
  acpSessionId: string;                 // the agent's
  kind: 'session' | 'subagent';
  parentId?: string;                    // subagents
  children: string[];                   // direct subagents, in order of appearance
  harnessId: string;                    // subagents: their root's
  workspaceKey?: string;                // top-level only (§3.1)
  title: { text: string; source: 'user' | 'fixed' | 'agent' | 'folder' };
  description?: string;                 // subagents
  cwd: string;                          // subagents: their effective cwd (inherited when not reported)
  additionalDirectories: string[];
  createdAt: string;
  lastSeenAt: string;
  lastViewedTurnAt?: string;            // §8.2 session/markViewed
  lastTurnEndedAt?: string;
  archived: boolean;
  group?: string;
  run: {
    state: 'running' | 'idle' | 'requires_action' | 'unknown' | null;  // null: a subagent with no reported state
    stopReason?: string;                // ACP stop reason (§2)
    error?: { message: string; data?: unknown };
    promptInFlight: boolean;
    replacing?: boolean;                // a new session is being started in its place (/clear, reset)
  };
  connection: {
    status: 'connected' | 'connecting' | 'disconnected';
    issue?:
      | { kind: 'missingFolder'; path: string }
      | { kind: 'cannotReconnect' }
      | { kind: 'exited'; code?: number | null; signal?: string | null }
      | { kind: 'failed'; message: string }
      | { kind: 'stopped'; reason: 'hostRestart' | 'closed' | 'idle' };
    reconnectFailed?: { at: string; message: string };
  };
  agent?: { name: string; title?: string; version?: string; protocolVersion: 1 | 2 };
  capabilities?: {
    close: boolean; delete: boolean; resume: boolean; steering: boolean; images: boolean;
    quota: boolean; sunbeamMcp: boolean; cancelSubagent?: boolean;
  };
  configOptions: acp.SessionConfigOption[];   // modes included as category 'mode' (§2)
  commands: acp.AvailableCommand[];
  promptSuggestions?: string[];
  usage?: { used: number; size: number; cost?: acp.Cost };
  quota?: QuotaSnapshot;                // the agent process's account quota (today's QuotaSnapshot, #51)
  plans: { current?: acp.PlanUpdateContent; checklist?: acp.PlanUpdateContent; checklistStart?: number; hasHadPlan: boolean };
  modifiedFiles: ModifiedFileSummary[]; // §8.10
  git?: {
    branch?: string;                    // the cwd's current branch; absent when detached or unknown
    baseRef?: string;
    startCommit?: string;
    worktree?: { path: string; branch?: string; repo: string };  // only a worktree Sunbeam created
  };
  pendingInteractionIds: string[];      // this node's, oldest first (§7)
  queue: PromptQueueState;              // §7.6 (top-level only; empty for subagents)
  interrupted?: Interrupted;            // §10.2
  temporary?: TemporaryInfo;            // today's TemporaryInfo (#134)
  delegate?: DelegateInfo;              // today's DelegateInfo (#29)
  neverPrompted?: boolean;
  start: {                              // saved with the record: present also while disconnected
    presetId?: string;
    configOptions?: { configId: string; value: string | boolean }[];
    mcpServers?: string[];              // the Custom list; absent: Default (#159)
    remoteControl?: boolean;            // #222; absent: as the preset has it
  };
  setup?: {                             // the last setup's results: known once connected
    agentInstructions?: { status: 'sent' | 'unsupported' | 'off'; text?: string };
    mcp?: { sent: { name: string; transport: string; source: string }[]; skipped: { name: string; reason: string }[] };
  };
  _meta?: Record<string, unknown>;
}
```

`TemporaryInfo`, `DelegateInfo` and `QuotaSnapshot` are today's types in `src/model/types.ts` and `src/acp/types.ts`,
with `QuotaSnapshot.receivedAt` as an ISO time instead of epoch milliseconds, and `TemporaryInfo.originId` and
`DelegateInfo.callerId` as Sunbeam session IDs. The protocol package (3.1) copies them into its schemas; after that
the core uses the protocol's definitions.

**Attention** (who needs the user, unseen results) is derived by each client from `run.state`,
`pendingInteractionIds`, `lastTurnEndedAt` and `lastViewedTurnAt`, as `attentionModel.ts` does today. The host
derives the same for push notifications (E6).

### 5.3 State events for sessions

| Event `type` | Fields | Meaning |
| --- | --- | --- |
| `session.added` | `session: SessionSummary` | a new node (created, imported, a subagent appeared, a moved session arrived) |
| `session.updated` | `sessionId`, `patch: Partial<SessionSummary>` | top-level fields of the summary changed |
| `session.removed` | `sessionId`, `reason: 'deleted' \| 'forgotten' \| 'moved' \| 'replaced' \| 'subagentRemoved'`, `replacedBy?: string` | the node is gone from this host |

**Patch rule:** a field present in `patch` replaces the whole field (objects and arrays included); `null` clears an
optional field; an omitted field is unchanged. `sessionId` and `kind` never change; `acpSessionId` changes only on a
fresh start (§3). The host SHOULD
coalesce frequent changes (usage, `lastSeenAt`) to at most one `session.updated` per session per second.

## 6. Transcripts

### 6.1 Subscribing

Transcripts are large and stream fast, so they are sent only to clients that subscribe to a session (user
decision, #397). A subscription is per node: a chat that shows a subagent's transcript subscribes to that subagent.

### 6.2 Methods

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `session/subscribe` | `{sessionId, limit?: number}` (default 200, max 1000) | `TranscriptPage & {seq: number}` | `read` |
| `session/unsubscribe` | `{sessionId}` | `{}` | `read` |
| `transcript/page` | `{sessionId, before: string /* itemId */, limit?: number}` | `TranscriptPage & {seq: number}` | `read` |
| `transcript/item` | `{sessionId, itemId, offset?: number, length?: number, version?: string}` | `{json: string; start: number; end: number; size: number; version: string}` (the whole item's JSON, in ranges) | `read` |
| `text/read` | `{ref: {sessionId, itemId} \| {interactionId}, path: (string \| number)[], offset?: number, length?: number, version?: string}` | `{text: string; start: number; end: number; size: number; version: string}` | `read` |
| `terminal/output` | `{sessionId, terminalId, offset?: number, length?: number}` | `TerminalChunk` | `read` |

```ts
interface TranscriptPage {
  items: TranscriptItem[];              // oldest first; the last `limit` items, or those before `before`
  hasMore: boolean;                     // older items exist
  history: 'live' | 'replay' | 'cache'; // where the transcript came from (today's HistorySource)
  terminals: TerminalState[];           // terminals referenced by these items, output not included (§6.5)
}
```

- **Bounded objects.** Every transcript item and every interaction the host sends, in a page, an event, a snapshot
  or an interaction event, is at most 256 KiB of JSON:
  1. An object over 256 KiB first has its long strings (text blocks, tool call `rawInput` / `rawOutput` serialized
     as text, content text, permission and elicitation text) cut to 64 KiB each. It then carries `truncated: {path:
     (string | number)[], size: number}[]`, the JSON paths of the cut strings and their full sizes in bytes;
     `text/read` reads any of them whole, in ranges.
  2. If it is still over 256 KiB (many blocks, locations or entries), the host sends a **stub** instead: a transcript
     item `{itemId, at, kind, stub: {size: number}}`, or an interaction with its `request` replaced by `{kind,
     stub: {size: number}}`. `transcript/item` reads the full item's JSON in ranges; an interaction stub is read with
     `text/read` and `path: []`.
- **Reading an item in parts.** Items change while a client reads them (a tool call's status, streamed text), so
  `transcript/item` and `text/read` read a **frozen copy**. A call without `version` takes a copy of the item (or
  interaction) as it is now and returns its `version`; later parts pass that `version` and read the same copy, so
  the parts always join into one consistent value. The host keeps a copy for at least 60 s after its last use; a
  `version` it no longer has fails with `StaleVersion`, and the client starts over from offset 0 without `version`.
  While it reads, the client keeps the events for that item (`transcript.updated`, `transcript.textAppended`,
  `transcript.removed`, `interaction.resolved`) and applies them, in order, once it has the whole value: an update
  replaces the copy, and streamed text joins by its offset (§6.4).
- **Pages always advance.** A page holds at most `limit` items and at most 4 MiB of JSON, but always at least one
  item (bounded objects are at most 256 KiB); the host stops early and sets `hasMore` when the next item would not
  fit.
- **Watermarks.** `session/subscribe` and `transcript/page` return the `seq` at which their items are consistent, and
  sit at that `seq` in the event stream (§4.4). For items in a result, the client drops transcript events with a
  `seq` ≤ the result's (already included) and applies those with a greater one. Subscribing twice returns a fresh
  page and a new `seq`; it is not an error.
- Subscriptions end with the connection. A resumed connection gets them back through `hello.subscriptions` (§4.4).

### 6.3 `TranscriptItem`

Each item carries its data, so a client needs no other map to render it:

```ts
type TranscriptItem = {
  itemId: string;
  at: string;
  truncated?: { path: (string | number)[]; size: number }[];   // §6.2, bounded objects
  stub?: { size: number };              // §6.2: only itemId, at, kind and stub are present
} & (
  | { kind: 'message'; role: 'user' | 'agent' | 'thought'; messageId?: string; content: acp.ContentBlock[];
      promptId?: string;               // user messages sent through session/prompt
      steered?: boolean; title?: string; startedAt?: string; endedAt?: string }
  | { kind: 'toolCall'; toolCall: acp.ToolCallUpdate;   // every known field set
      canCancel?: boolean; shellChanges?: ShellChanges }
  | { kind: 'plan'; plan: acp.PlanUpdateContent; removed?: boolean }
  | { kind: 'interaction'; interaction: Interaction }   // §7.1, pending or finished
  | { kind: 'sessionMessage'; messageId: string; senderSessionId?: string; recipientSessionId?: string; text: string }
  | { kind: 'notice'; severity: string; title: string; description?: string }
  | { kind: 'compaction'; compactionId: string; status?: string; error?: string; summary?: string }
  | { kind: 'subagent'; childId: string }
  | { kind: 'turnEnd'; stopReason?: string; summary?: TurnSummary }
  | { kind: 'files'; caption?: string; files: acp.ContentBlock[]; afterToolCallId?: string; screenshot?: boolean }
  | { kind: 'divider'; label: string }
  | { kind: 'delegation'; card: DelegationCard }
  | { kind: 'unknown'; variant: string; raw: unknown }
);
```

`ShellChanges`, `TurnSummary` and `DelegationCard` are today's types (`src/model/types.ts`), copied into the protocol
package, with session IDs as Sunbeam IDs. Message text travels as `ContentBlock[]` (text blocks for streamed text;
attachments as `resource_link`, `resource` or `image` blocks, large ones as blobs, §1.1), replacing today's `text` +
`attachments`. `senderSessionId` and `recipientSessionId` are Sunbeam IDs when the host knows the session, otherwise
the agent's.

### 6.4 Transcript events (subscribers only)

| Event `type` | Fields | Meaning |
| --- | --- | --- |
| `transcript.appended` | `sessionId`, `item: TranscriptItem`, `afterItemId?: string` | a new item: right after `afterItemId` (files placed after their tool call, today's `addSentFiles`), or at the end when it is absent |
| `transcript.updated` | `sessionId`, `itemId`, `item: TranscriptItem` | the item replaced whole (a tool call's status, a plan, an interaction's outcome) |
| `transcript.textAppended` | `sessionId`, `itemId`, `blockIndex: number`, `offset: number`, `text: string` | streamed text for the text block at `blockIndex` of a `message` item (a new text block when `blockIndex` is one past the last), starting at byte `offset` of that block's full text |
| `transcript.removed` | `sessionId`, `itemId` | the item is gone (a steer the agent didn't take, today's `removeMessage`) |
| `transcript.reset` | `sessionId`, `reason: 'replay' \| 'clear' \| 'reconnect' \| 'moved'` | the transcript was replaced; subscribers call `session/subscribe` again |
| `terminal.updated` | `sessionId`, `terminal: TerminalState` | a terminal's command, cwd, exit status or retained range changed |
| `terminal.output` | `sessionId`, `terminalId`, `start: number`, `end: number`, `data: string` | output appended: the bytes from `start` to `end` (§6.5) |

- `transcript.appended` and `transcript.updated` carry bounded items (§6.2), cut or stubbed like pages.
- A `transcript.textAppended` carries at most 64 KiB; longer text arrives as several events. The client keeps, per
  text block, how many bytes it has (`have`): when `offset` equals `have` it appends; when `offset` is greater (the
  block was cut, or an event was dropped) it reads `[have, offset)` with `text/read` and then appends; when `offset +
  length` ≤ `have` it ignores the event; when it overlaps, it appends only the bytes past `have`. A client that holds
  a stub keeps the text events for it while it reads the item and applies them afterwards by the same rule (§6.2).

### 6.5 Terminals

```ts
interface TerminalState {               // today's TerminalState without `output`
  terminalId: string;
  command?: string; cwd?: string; exitStatus?: { exitCode?: number | null; signal?: string | null };
  canCancel?: boolean; stale?: boolean; earlier?: boolean; label?: string;
  retainedStart: number;                // offset of the oldest byte still kept
  end: number;                          // offset after the last byte received so far
}
interface TerminalChunk {
  data: string;                         // UTF-8 text from start to end
  start: number;                        // where data starts
  end: number;                          // where the next read starts
  size: number;                         // the terminal's output so far: TerminalState.end at the time of the read
  truncated: boolean;                   // output before `start` that was asked for is gone
}
```

- **Offsets** are byte positions in the UTF-8 output since the terminal started (after the host's decoding), absolute
  and only growing: 0 is the first byte the terminal ever produced, whatever was dropped since.
- The host keeps at most `sunbeam.transcript.maxTerminalOutput` bytes per terminal and drops the oldest, moving
  `retainedStart` forward.
- `terminal/output` without `offset` reads from `retainedStart`; with an `offset` below `retainedStart` it reads from
  `retainedStart` and sets `truncated`. It returns at most `length` bytes (default and maximum 4 MiB); a client reads
  on from `end` while `end < size`, as §1 describes.
- **Joining events.** The client keeps `have`, the offset after its last byte, and for each `terminal.output`
  event:
  - `end` ≤ `have`: ignores it (already there);
  - `start` ≤ `have` < `end`: appends only the bytes from `have` to `end` (drops the first `have - start` bytes of
    `data`; `have` is on a character boundary);
  - `start` > `have`: a gap; it reads `[have, start)` with `terminal/output` (which may report `truncated` if that
    output is gone), then appends the event.

## 7. Interactions

An **interaction** is a request from an agent, or from the host, that waits for a person: a permission request, an
elicitation, a sign-in method choice, or a restart confirmation (§10.3).

### 7.1 Shape

```ts
interface Interaction {
  interactionId: string;                // int_… (§3), never reused
  sessionId?: string;                   // the node that asked; absent for host interactions and for sign-ins with no session yet
  kind: 'permission' | 'elicitation' | 'authentication' | 'restart' | string;
  createdAt: string;
  async?: boolean;                      // a non-blocking question (#84): the turn keeps running
  state: 'pending' | 'answered' | 'cancelled' | 'expired';
  request:
    | { kind: 'permission'; title: string; description?: string;
        subject?: acp.RequestPermissionSubject;   // tool_call, command or a custom subject (§2)
        options: acp.PermissionOption[] }
    | { kind: 'elicitation'; elicitation: acp.CreateElicitationRequest }
    | { kind: 'authentication'; harnessId: string; harnessName: string; methods: acp.AuthMethod[];
        during: 'session' | 'create' | 'import'; reason?: string }   // probes never ask (§8.5)
    | { kind: 'restart'; reason: 'update' | 'restart'; version?: string;
        runningSessions: string[]; pendingInteractions: number; queuedPrompts: number };
  resolution?: {
    at: string;
    by: ClientRef | { kind: 'agent' } | { kind: 'host'; reason: 'agentStopped' | 'turnCancelled' | 'sessionClosed' | 'hostRestart' };
    answer?: InteractionAnswer;         // for 'answered'
    outcome: string;                    // for display: the option's name, "Accepted", "Declined", "Cancelled", "Expired"
  };
}
interface ClientRef { clientId: string; name: string; kind: string }
```

### 7.2 Answering

`interaction/answer` — params `{interactionId, answer: InteractionAnswer}`, result `{}`.

```ts
type InteractionAnswer =
  | { kind: 'permission'; outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }
  | { kind: 'elicitation'; response: acp.CreateElicitationResponse }   // accept (with content) / decline / cancel
  | { kind: 'authentication'; methodId: string; terminalCompleted?: true }   // required for terminal methods (§7.3)
  | { kind: 'authentication'; cancelled: true }
  | { kind: 'restart'; choice: 'now' | 'whenIdle' | 'cancel' };
```

- **Scope:** `approve` for `permission`, `elicitation` and `authentication`; `admin` for `restart`. The client must
  also hold the `interactive` role (`RoleRequired`).
- **First answer wins.** The host handles answers to one interaction one at a time. The first valid answer sets the
  state to `answered`; the host passes it to the agent and sends `interaction.resolved` to every client.
- **Stale answers are refused** with `InteractionNotPending` (data: `{state, resolution}`) when the interaction is
  `answered`, `cancelled` or `expired`, and with `InteractionNotFound` for an ID the host never issued. Because IDs
  are never reused, a late "Allow" can never land on a newer request (#315).
- An answer whose `kind` doesn't match, or an `optionId` / `methodId` not among the offered ones, fails with
  `-32602`.
- Every answer is written to the audit log with the answering client (0.4).

### 7.3 Sign-in

- **Agent methods** (`type: "agent"`): the host calls ACP `authenticate` with the chosen `methodId`, as today; the
  remembered method is tried first and the user is asked only when it fails or is no longer offered (record 0002 §3).
- **Terminal methods** (`type: "terminal"`) run the agent's login command in a terminal the user can type into, which
  a headless host doesn't have. ACP forbids passing a terminal method to `authenticate` / `auth/login`, so the host
  never does; as today, a successful login is followed by **retrying the request that was blocked** (`session/new`,
  `session/load`, `session/resume` and so on), starting the agent again first when its process ended.
  - Only a client with the `ide` role, `approve` and the client feature `terminalAuth` (§9.2) may choose a terminal
    method. Other clients show such methods as unavailable ("Sign in from VS Code"); choosing one without them fails
    with `NotSupported`.
  - The command is not in the interaction, which every `read` client receives: it includes the harness's launch
    environment, which may hold secrets. The chosen client asks for it with `interaction/terminalCommand`
    `{interactionId, methodId}` → `{command: string; args: string[]; cwd: string; env: acp.EnvVariable[]}`: the
    harness's launch command with the method's `args`, and its launch environment with the method's `env` laid over
    it (`{...launch.env, ...method.env}`, as today). Scope `approve`, role `ide`, feature `terminalAuth`; only while
    the interaction is pending.
  - The client runs the command in its own terminal and answers `{kind: 'authentication', methodId,
    terminalCompleted: true}` once it exited with code 0. A terminal method answered without `terminalCompleted:
    true` fails with `-32602`. If the retried request fails again for sign-in, the host raises a new interaction.
  - Terminal methods are never remembered (only agent methods are, record 0002 §3).

### 7.4 Lifecycle

| From `pending` to | When | `resolution.by` |
| --- | --- | --- |
| `answered` | a client's answer was accepted | that client |
| `cancelled` | the turn was cancelled (`session/cancel`, archive, close), or the agent withdrew it (URL elicitation completed: `elicitation/complete`, or the ACP request was cancelled) | `host` with `turnCancelled` / `sessionClosed`, or `agent` |
| `expired` | the agent process that asked stopped (exit, crash, host restart) | `host` with `agentStopped` / `hostRestart` |

There is no timeout: an interaction never ends because time passed. When a restart stops a session (§10.3), its
pending interactions are expired **before** its turn is cancelled, so they always end as `expired` with
`hostRestart`, never as `cancelled`.

### 7.5 With nobody connected

- A pending interaction waits **with no time limit** and is **never approved, declined or cancelled by default**.
- It is part of the **first snapshot** any client gets (`Snapshot.interactions`) and of the session's
  `pendingInteractionIds`.
- The host keeps running while it waits: a pending interaction blocks idle shutdown (record 0002 §4) and an
  unconfirmed restart (§10.3).
- It ends only as §7.4 lists: answered, cancelled with its turn, or expired when the asking agent stops.
- The server saves pending interactions (4.2) so that after a crash it can show them as expired (§10.2) rather than
  losing them.

Interaction events (state events, every client with `read`):

| Event `type` | Fields |
| --- | --- |
| `interaction.pending` | `interaction: Interaction` |
| `interaction.resolved` | `interactionId`, `sessionId?`, `state: 'answered' \| 'cancelled' \| 'expired'`, `resolution` |

Subscribers of the session also get the matching `transcript.appended` / `transcript.updated` for its
`interaction` item. Clients without the `interactive` role receive these events too, to show that a session waits.

### 7.6 Prompt queue

The core owns each top-level session's prompt queue (#316); every client sees the same queue.

```ts
interface QueuedPrompt {
  promptId: string;
  content: acp.ContentBlock[];          // images as blobs (§1.1), so the queue stays small
  title?: string;                       // a generated prompt's name (#231)
  addedAt: string;
  addedBy: ClientRef;
  droppedImages?: string[];             // images that didn't survive a restart (#316)
  maybeSent?: boolean;                  // it was being sent when it was handed back (#316)
  handoff?: { clientId: string; handoffId: string; at: string };   // being handed to that client (below)
}
interface PromptQueueState {
  queued: QueuedPrompt[];               // waiting for the current turn to end, oldest first
  sending?: { promptId: string; stage: 'accepted' | 'requested' | 'received' };
  returned: QueuedPrompt[];             // handed back, never sent by themselves
}
```

Event (state event, every client with `read`): `queue.changed` with `sessionId` and `queue: PromptQueueState`
(replaced whole; it holds text and blob references only).

**Sending:**

- **`session/prompt`** (§8.2) with a new `promptId`: sent at once when the session is idle; added to `queued` when a
  turn runs (or `mode: 'steer'` sends it into the running turn). When the turn ends, the host sends the oldest queued
  prompt, as today (#47).
- **Acceptance is saved before sending.** The host saves the prompt's acceptance (its `promptId`, content and
  `sending.stage = 'accepted'`) in its store, and only then sends `session/prompt` to the agent and answers the
  client; it moves the stage to `requested` once the ACP request is out.
- **`received` needs proof that the agent took this prompt**, not just any update after the request (a title, usage,
  config or commands update can come first):
  - v2: the `session/prompt` answer (which v2 sends once the message is inserted) or a `user_message` update with the
    answer's `messageId`;
  - v1: the `session/prompt` answer, or an update that belongs to the new turn: an agent message or thought chunk, a
    tool call or a plan.

  A host that stops while a prompt is `accepted` or `requested` doesn't know whether the agent got it: on restart
  that prompt goes to `returned` with `maybeSent: true` (§10.2), never sent again by itself.
- **Repeats are ignored, always.** The host remembers every `promptId` it accepted for a session (saved with the
  acceptance, across restarts) for at least 7 days and at least the last 1000 per session, **including prompts it
  later handed back**. A repeat changes nothing and starts nothing; its content isn't compared. It returns the first
  call's result with `duplicate: true`, with its `disposition` brought up to date: `sent` or `steered` once the
  agent got it, `queued` while it is still in `queued`, and `returned` for a prompt that left the queue without being
  sent (handed back, taken by a client, acknowledged in a draft or removed with `queue/remove`). So a late transport
  retry after a cancel, a `queue/take` or a host restart never sends a handed-back prompt by itself, and never
  reports a prompt as queued that is gone.
- **One `promptId` per user send.** A client reuses a `promptId` only to retry the same call after a lost answer.
  Every send the user asks for gets a new `promptId`, including a resend of a handed-back prompt, changed or not.
  v2 agents get the `promptId` as `idempotencyKey`, so the agent ignores a transport retry that reaches it twice, but
  still runs a prompt the user sends again on purpose after its turn was lost. Resending a `maybeSent` prompt can
  therefore run it twice; the composer says "may have been sent" so the user decides (#316).

**Handing prompts back:**

- When a turn is cancelled, the session disconnects, or the host restarts (§10.2), the queued prompts move to
  `returned` in order; the prompt that was being sent joins them with `maybeSent: true` when the agent may have it.
  Returned prompts are **never sent by themselves**.
- **Two-step handoff.** A client takes returned prompts with `queue/claim`, or one queued prompt with `queue/take`,
  giving a client-generated `handoffId`. The host marks the prompts with `handoff` (they stay in `returned`, a taken
  prompt moves there) and returns them. The client puts them into its composer, reads their blobs (§1.1), saves its
  draft, and then calls `queue/ack` with the `handoffId`; only then does the host remove them. Until the ack:
  - **A claim covers only free prompts**: those in `returned` with no handoff, or whose handoff has lapsed (below).
    Prompts returned after a handoff was made are free, so a later `queue/claim` (from the owner with a new
    `handoffId`, or from another client) takes them as a new handoff; the earlier handoff keeps its own prompts.
  - The same client repeating the call with the same `handoffId` gets the same prompts (a retry after a lost answer),
    never prompts returned since.
  - No other client can claim them while the owner is connected, **and for 5 minutes after its last connection
    closed** (long enough for a window reload). The owner can still `queue/ack` during that time, and afterwards too,
    as long as no other client has claimed them.
  - After the 5 minutes the handoff **lapses**: the prompts stay marked with the old handoff until another client
    claims them, which **reassigns** them (a window that closed before it saved its draft gives them back, as today's
    `handedDraft` does). Reassigning ends the old handoff.
  - **Taking over from a connected owner.** A handoff the owner never acknowledges (its composer failed, or it lost
    the `handoffId`) would otherwise stay with it as long as it is connected. Every client sees each prompt's
    `handoff` in the queue, so it can offer "Take over" on prompts held by another client; the user's choice sends
    `queue/claim` with `takeOver: true`, which also reassigns prompts whose owner is still connected. The host never
    takes over by itself, and the old owner learns of it from `queue/ack` (`reassigned`) and `queue.changed`.
  - The saved handoff survives host restarts; the 5 minutes count from the restart when the owner hasn't reconnected.
- **`queue/ack` answers with a status:** `acknowledged` (the prompts are removed; also for a repeat of an ack the host
  remembers, for 24 hours), `reassigned` (another client has them now: the old owner drops those prompts from its
  composer if they are unchanged there, and otherwise keeps them and tells the user they were also given to another
  window), or `unknown`.
- The user message a queued prompt becomes carries its `promptId` (`TranscriptItem` `message.promptId`), so clients
  can match it.

## 8. Methods

All methods are requests from the client to the host unless marked **host → client**. The **scope** column follows
record 0002 §8; the security spec (0.4) is authoritative. Every method needs a completed `hello`.

Common errors, in addition to those listed per method: `SessionNotFound`, `ScopeRequired`, `RoleRequired`,
`NotSupported` (the agent lacks the capability), `SessionNotConnected`, `AgentError` (§11).

### 8.1 Sync and retries

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `hello` | `Hello` | `Welcome` | — |
| `ping` | `{}` | `{}` | — |
| `sync/snapshot` | `{}` | `Snapshot` | `read` |
| `sync/snapshotPage` | `{cursor}` | `{sessions: SessionSummary[]; more?: string}` (§4.2) | `read` |
| `session/subscribe`, `session/unsubscribe`, `transcript/page`, `transcript/item`, `text/read`, `terminal/output` | §6.2 | | `read` |
| `blob/read`, `blob/write` | §1.1 | | `read`, `prompt` |

**Retrying methods that start something.** `session/create`, `session/duplicate`, `session/reset`,
`session/import` and `prompts/run` take a client-generated `requestId`. The host remembers each `requestId` with the
calling client and the result for at least 24 hours (saved, across restarts). A repeat from the same client returns
the first result (or, while the first call still runs, waits for it) and starts nothing new. `session/prompt` and the
queue methods are retried safely through `promptId` and `handoffId` instead.

**Work a crash left half done.** The host saves the request (its `requestId`, params and `state: 'started'`)
**before** it starts any work, and records each side effect as it completes it (worktree created, agent session
created, session record saved, first prompt accepted). After a restart, a request still `started` is settled, never
run again:

- A session record that was saved: the request ended well; a retry returns its `sessionId` (and the first prompt's
  result if that was accepted; an unaccepted first prompt is not sent).
- No session record: anything created on the way is kept, not deleted: a worktree and branch stay owned by Sunbeam and
  show in `worktree/list` with no sessions, for the user to remove; an agent session is left to the agent. A retry
  fails with `RequestOutcomeUnknown`, data `{created: {worktree?: string; branch?: string; acpSessionId?: string}}`,
  and the client offers to start again (with a new `requestId`).

### 8.2 Session lifecycle and turns

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `session/create` | `SessionCreate` (below) | `{sessionId; prompt?: PromptResult}` | `prompt`; `approve` beyond the allowlist (below) |
| `session/prompt` | `{sessionId, promptId, content: acp.ContentBlock[], title?: string, mode?: 'auto' \| 'steer'}` | `PromptResult` | `prompt`; checked as `session/setConfigOption` when it is a settings command (below) |
| `session/cancel` | `{sessionId}` (a subagent ID cancels that subagent, when it can be cancelled) | `{}` | `prompt` |
| `session/setConfigOption` | `{sessionId, configId, value: string \| boolean}` | `{configOptions: acp.SessionConfigOption[]}` | `prompt` for categories `model`, `model_config`, `thought_level`, `speed`; `approve` for any other category or none |
| `session/rename` | `{sessionId, title: string \| null}` (`null` or empty: back to the agent's title or the folder name) | `{}` | `prompt` |
| `session/setArchived` | `{sessionId, archived: boolean}` (archiving a working session cancels its turn, #303) | `{}` | `prompt` |
| `session/setGroup` | `{sessionId, group: string \| null}` | `{}` | `prompt` |
| `session/markViewed` | `{sessionId, turnEndedAt: string}` (below) | `{lastViewedTurnAt: string}` | `read` |
| `session/reconnect` | `{sessionId}` | `{}` | `prompt` |
| `session/close` | `{sessionId}` (stops the agent's session; the record stays) | `{}` | `prompt` |
| `session/delete` | `{sessionId}` (ACP delete where supported, then removes the record) | `{}` | `prompt` |
| `session/forget` | `{sessionId}` (removes the record only) | `{}` | `prompt` |
| `session/reset` | `{requestId, sessionId, firstPrompt?: {promptId, content, title?}}` (`/clear`: a new session in its place with the old one's start settings; `session.removed` with `replaced`) | `{sessionId; prompt?: PromptResult}` | as `session/create` with the settings it copies (below) |
| `session/duplicate` | `{requestId, sessionId, workspaceKey?}` (New session from this one: same harness, folder, preset and settings) | `{sessionId}` | as `session/create` with the settings it copies |
| `session/listImportable` | `{harnessId, cwd}` (starts the agent to ask it; `cwd` must pass the trust check, `NotTrusted`) | `{sessions: {acpSessionId, title?, updatedAt?, cwd}[]}` | `prompt` |
| `session/import` | `{requestId, harnessId, acpSessionId, cwd, workspaceKey?, title?}` | `{sessionId}` | `prompt` |
| `subagent/remove` | `{sessionId}` (a finished subagent's node) | `{}` | `prompt` |
| `session/dismissInterrupted` | `{sessionId}` (§10.2) | `{}` | `prompt` |

```ts
interface SessionCreate {
  requestId: string;                    // §8.1
  harnessId: string;
  cwd: string;
  additionalDirectories?: string[];
  workspaceKey?: string;
  title?: string;                       // a fixed title (#34)
  presetId?: string;
  configOptions?: { configId: string; value: string | boolean }[];
  mcpServers?: string[] | null;         // the Custom list by name; null or absent: Default (#159)
  remoteControl?: boolean;              // #222; absent: as the preset has it
  worktree?: { branch: string; base: string; path?: string };   // a new worktree for the session (§8.9)
  firstPrompt?: { promptId: string; content: acp.ContentBlock[]; title?: string };
}
type PromptResult = {
  promptId: string;
  disposition: 'sent' | 'queued' | 'steered' | 'applied' | 'returned';
  // 'applied': a settings command, no turn (below); 'returned': a repeat of a prompt that left the queue unsent (§7.6)
  duplicate?: boolean;                  // a repeat of an accepted promptId (§7.6)
};
```

- **Starting a session beyond the allowlist needs `approve`** (record 0002 §8). It applies to `session/create`,
  `session/reset`, `session/duplicate` and `prompts/run` alike, checked on the settings the new session would
  actually start with (for reset and duplicate, those copied from the old session: its preset, permission mode,
  config options and Remote Control choice). Any of these needs `approve`:
  - a permission mode other than the harness default;
  - a preset with `_meta` or startup commands;
  - Remote Control turned on (`remoteControl: true`, or a preset that turns it on): it runs the harness's Remote
    Control command at startup;
  - an initial config option whose category isn't in the allowlist or isn't known yet;
  - a `firstPrompt` that is a settings command outside the allowlist (below).

  A client with only `prompt` gets `ScopeRequired`; the host does not silently drop the settings.
- **Settings commands in prompts** (`/model x`, `/effort x`, `/mode x`, `/fast on`, #56): the host recognizes them as
  today (`settingsCommand`) and checks them as the `session/setConfigOption` they become. When the host applies one
  without a turn, the result is `disposition: 'applied'`: no user message appears and no turn starts; the setting's
  change arrives as `session.updated`. The `promptId` still counts as accepted (a repeat is ignored).
- `session/prompt` on a session that is not connected reconnects it first, as today; on a session whose host can't
  run it fails with `SessionNotConnected`.
- `mode: 'steer'` on an idle session sends the prompt as a normal turn; on an agent without steering it fails with
  `NotSupported`.
- **`session/markViewed`** names the finished turn the client actually showed: `turnEndedAt` is the
  `lastTurnEndedAt` the client had when the user saw the result. The marker moves only forward and never past the
  host's last turn end: the host sets `lastViewedTurnAt = max(current, min(turnEndedAt, lastTurnEndedAt))` and
  returns the value. A call that arrives late, after a newer turn ended, therefore never marks the newer turn seen.

### 8.3 Queue

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `queue/remove` | `{sessionId, promptId}` (from `queued` or `returned`) | `{}` | `prompt` |
| `queue/take` | `{sessionId, promptId, handoffId}` (hands a queued prompt to this client to edit, §7.6) | `{prompt: QueuedPrompt}` | `prompt` |
| `queue/claim` | `{sessionId, handoffId, takeOver?: boolean}` (hands the free returned prompts to this client; `takeOver` also those another client holds, §7.6) | `{prompts: QueuedPrompt[]}` (this handoff's prompts; empty when none are free) | `prompt` |
| `queue/ack` | `{sessionId, handoffId}` (the client saved them: the host removes them) | `{status: 'acknowledged' \| 'reassigned' \| 'unknown'}` (§7.6) | `prompt` |
| `queue/steer` | `{sessionId, promptId}` (sends a queued prompt into the running turn) | `PromptResult` | `prompt` |

`queue/remove`, `queue/take` and `queue/steer` on a prompt that is no longer in the queue, or that another client is
being handed, fail with `PromptNotQueued`.

### 8.4 Interactions

`interaction/answer` (§7.2), and `interaction/terminalCommand` for terminal sign-in (§7.3).

### 8.5 Harness settings before a session

The New Session form shows a harness's models, modes and other options before any session exists. Today the
extension gets them by probing the agent (`HarnessProbes`); the host does the same.

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `harness/probe` | `{harnessId, presetId?: string, refresh?: boolean}` | `HarnessProbe` | `read` for the cached result; `prompt` with `refresh: true` (and as `session/create` for the preset, §8.2) |

```ts
interface HarnessProbe {                // today's HarnessProbeResult and HarnessProbeState
  harnessId: string;
  presetId?: string;
  state: 'ready' | 'probing' | 'failed' | 'signInRequired' | 'none';   // 'none': never probed
  agent?: { name: string; title?: string; version?: string; protocolVersion: 1 | 2 };
  configOptions: acp.SessionConfigOption[];   // modes as category 'mode' (§2)
  byModel?: Record<string, acp.SessionConfigOption[]>;   // the options valid with each model value
  commands: acp.AvailableCommand[];
  mcp?: { stdio: boolean; http: boolean; sse: boolean; acp: boolean };   // MCP transports the agent accepts
  probedAt?: string;
  error?: string;
}
```

- **Only `refresh` starts an agent.** Without it the host answers from its cache and starts nothing, so `read` is
  enough. `refresh: true` (the form's Retry, or a harness never probed) starts the agent and needs `prompt`, plus
  `approve` for a preset beyond the allowlist, as `session/create` does. While a probe runs, the result has `state:
  'probing'`, and the finished probe arrives as the state event `harness.probed` with `{probe: HarnessProbe}`.
- **Probes never ask anyone.** As today, a probe signs in only with the remembered method; when that isn't enough it
  ends with `state: 'signInRequired'` and raises no interaction, so a probe can never hold up idle shutdown or a
  restart. The user signs in when starting a session.
- The New Session form offers the options of `byModel[model]` once a model is chosen, so it never sends options the
  chosen model doesn't accept.

### 8.6 Temporary runs and reviews

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `prompts/run` | `{requestId, originSessionId, libraryPromptId, harnessId?, presetId?, input?: {text: string; uri?: string}, variables?: Record<string, string>}` | `{runId, sessionId?}` | `prompt`; as `session/create` for the preset (§8.2) |
| `temporary/cancel` | `{runId}` | `{}` | `prompt` |

- `runId` exists from the start; `sessionId` only once the temporary session has started, so a run is cancelled by
  `runId`, also while it is starting (today's `TemporaryRuns.cancel`). The run's state shows on its `delegation` item
  in the origin session's transcript and, once started, in the temporary session's `temporary` field.
- Delegate sessions (#29) are started by agents through the Sunbeam MCP tools, not by clients; clients see them as
  sessions with `delegate` set. Reviews (Review branch, Review changes, the committee) are prompts from the library
  run as `session/prompt` or `prompts/run`; their findings are transcript items.

### 8.7 Search and turn summaries

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `search/transcripts` | `{query: string, limit?: number, sessionIds?: string[]}` | `{hits: {sessionId, itemId, snippet: string, at: string}[]}` | `read` |

Turn summaries are part of `turnEnd` items (§6.3).

### 8.8 Quota

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `quota/refresh` | `{sessionId}` | `{quota?: QuotaSnapshot}` | `read` |

### 8.9 Worktrees

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `worktree/list` | `{repo?: string}` | `{worktrees: {path, branch?, repo, sessionIds: string[], dirty: boolean, merged?: boolean}[]}` (only worktrees Sunbeam created) | `read` |
| `worktree/remove` | `{path, deleteBranch: boolean, force?: boolean}` | `{closedSessions: string[]; branch: 'deleted' \| 'kept' \| 'none'; keptReason?: 'unmerged' \| 'checkedOut' \| 'notOwned' \| 'noBase'}` | `admin` |

- **Sessions using the worktree** (cwd or an additional directory inside it, subagents included):
  - If any of them runs a turn, has a pending interaction or a queued or sending prompt, the call fails with
    `WorktreeInUse` (data `{sessionIds}`) and changes nothing; the user ends that work first.
  - Otherwise the host closes every connected one (`session/close`) and waits until their agent processes have
    stopped, before it looks at the worktree. The closed sessions are listed in `closedSessions`, as today's cleanup
    does.
- **Then it checks for changes again**, after the sessions stopped: a worktree with uncommitted or untracked changes
  is removed only with `force: true` (`git worktree remove --force`); without it the call fails with
  `WorktreeDirty` (data `{path, files: number}`) and removes nothing (the sessions stay closed). A client asks the
  user a second time before it sends `force`, as today's cleanup does.
- **`deleteBranch`** deletes the branch Sunbeam created with the worktree only when it is merged into the session's
  **recorded base**: `git merge-base --is-ancestor <branch> <baseRef>` succeeds, as today's
  `deleteBranchIfMerged`. Then it deletes with `git branch -D` (the check is already done, and `-d` would compare
  against the branch's upstream or `HEAD` instead). Otherwise the branch is kept and the result says why (`noBase`
  when the recorded base no longer exists).
- The host never removes a worktree or branch it did not create (`NotOwned`). Confirmation is the client's job: a
  client MUST ask the user before calling `worktree/remove`, `session/delete` or `session/forget`.

### 8.10 Modified files, diffs and file contents

`ModifiedFileSummary` (in `SessionSummary.modifiedFiles`): `{path, kind?: 'added' | 'modified' | 'deleted',
editCount, firstToolCallId?, lastToolCallId?, sources: string[]}`.

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `files/changes` | `{sessionId, scope: DiffScope}` | `{files: {path, oldPath?, kind: 'added' \| 'modified' \| 'deleted' \| 'renamed'}[]; base?: string /* commit */}` | `read` |
| `files/patch` | `{sessionId, scope: DiffScope, paths?: string[], offset?: number, length?: number, version?: string}` | `{patch: string; start: number; end: number; size: number; version: string}` (unified diff) | `read` |
| `files/read` | `{sessionId, path, at: FileVersion, offset?: number, length?: number, version?: string}` | `{exists: boolean; size?: number; start?: number; end?: number; text?: string; data?: string; mimeType?: string; version?: string}` | `read` |
| `files/lastEdit` | `{sessionId, path, field: 'oldText' \| 'newText' \| 'patch', offset?: number, length?: number, version?: string}` | `{exists: boolean; text?: string \| null; start?: number; end?: number; size?: number; version?: string}` (the last edit's texts, for the Modified Files fallback outside git) | `read` |

```ts
type DiffScope = 'branch' | 'agent' | 'uncommitted' | 'lastTurn' | { commit: string };
type FileVersion = 'mergeBase' | 'start' | 'head' | 'working' | { commit: string } | { shellBefore: string /* toolCallId */ } | { shellAfter: string };
```

- **Scopes:**
  - `branch`: the working tree against the merge-base of `baseRef` (overview §7), as the Branch ▸ Open All Changes
    view shows it.
  - `agent`: the same diff against the same merge-base, **filtered** to the session's modified files, as today's
    Modified Files view shows it.
  - `uncommitted`: the working tree against `HEAD`.
  - `lastTurn`: the files of the last turn's summary, against the merge-base.
- **Reading in parts** follows §1: `length` defaults to, and is at most, 4 MiB; the result covers `[start, end)`,
  there is more when `end < size`, and the next read starts at `end`. `files/read` returns `text` for UTF-8 text and
  `data` (base64) otherwise, and `size`, the whole file's size. `files/patch` and `files/lastEdit` work the same way
  on their text.
- **One version across parts.** `files/read`, `files/patch` and `files/lastEdit` return a `version`: the commit for
  a committed version, for the working tree (or a patch against it) a hash of the whole content the host read, and
  for `files/lastEdit` the ID of the edit (a newer edit to the path changes it). A client
  reading further parts sends that `version`; when the content has changed since, the call fails with
  `StaleVersion` and the client starts over from offset 0. The host keeps nothing between calls: it recomputes and
  compares.
- **Per-edit diffs in chat** don't use `files/lastEdit`: each tool call keeps its own texts in its `Diff`, large ones
  as blobs (§2). `files/lastEdit` serves only the Modified Files view's fallback for files outside git (today's
  `lastOldText` / `lastNewText` / `lastPatch`).
- Paths MUST be inside the session's roots (cwd and `additionalDirectories`) or the git repository of the cwd
  (`OutsideRoots`).
- VS Code's `sunbeam-edit:` documents read through `files/read` (record 0002 §9).

### 8.11 Logs

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `log/read` | `{kind: 'protocol' \| 'host', sessionId?: string, after?: string /* cursor */, limit?: number}` | `{entries: {at, level, text}[]; cursor: string}` (secrets redacted, as in today's logs; at most 4 MiB per call) | `admin` |

### 8.12 Host

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `host/restart` | `{reason: 'update' \| 'restart', version?: string}` | `{state: 'restarting' \| 'waiting'; interactionId?: string}` (§10.3) | `admin` |

### 8.13 IDE routing (`ide` role)

A client with the `ide` role describes its workspace in `hello.ide` and keeps its open documents current:

```ts
interface IdeHello {
  workspaceKey: string;
  folders: string[];                    // normalized like §3.1
  openDocuments: string[];              // paths open in editors (dirty or not)
  tools: { name: string; timeoutMs?: number }[];   // the IDE tools it serves (today's ide/, browser/ and ui/ MCP tools)
}
```

- `ide/documentsChanged` (**notification**, client → host): `{openDocuments: string[]}`, replaced whole. A client
  sends it **at once** when a document opens, and debounced (200 ms) when documents only close. This settles record
  0002's follow-up for 4.6 in favour of a pushed list, used as a **routing hint**: it picks which client to ask
  first, without a round trip to every client for every read.
- Routing follows record 0002 §8: IDE tools go to the client with the session's workspace key, else to one whose
  folders contain the cwd; `fs` requests go to the client that has the file open (the routed client first).

Requests **host → client** (the client answers them):

| Method | Params | Result |
| --- | --- | --- |
| `ide/readFile` | `{sessionId, path, offset?: number, length?: number, version?: string}` | `{text: string; start: number; end: number; size: number; version: string} \| {notOpen: true}` (the buffer, unsaved changes included; in ranges, §1) |
| `ide/writeFile` | `{sessionId, path, text: string}` | `{} \| {notOpen: true} \| {tooLarge: true}` (through `WorkspaceEdit`, saved before it answers) |
| `ide/tool` | `{sessionId, tool: string, arguments: unknown}` | `{content: acp.ContentBlock[]; isError?: boolean}` (the MCP tool result) |

- **Sizes:** `ide/readFile` returns at most 4 MiB per call; the host reads a larger buffer in parts, passing the
  `version` (the client's document version) so the parts match, and starts over when it changed. `ide/writeFile`
  carries at most 8 MiB of text; the host never sends a larger write to an editor: it fails the agent's
  `fs/write_text_file` for a file open in an editor with an error saying the file is too large to write through the
  editor, and never writes it to disk behind the editor either. A client answers `tooLarge` when it can't apply
  the edit for size.
- **Line ranges:** ACP's `line` and `limit` on `fs/read_text_file` are applied by the host to the text it read.

**Which clients must be asked before the host's file system is used** (the **eligible** clients, for a path): every
connected `ide` client that lists the path as open, whose folders contain the path, **or** that is the session's
routed client (by `workspaceKey`, §6 of record 0002). The routed client counts even when the path is outside its
folders (a worktree next to the repository, an `additionalDirectories` entry, a window with no folder), so a file it
opened a moment ago, whose `ide/documentsChanged` is still on its way, is never missed.

- **Reads:** the host asks the eligible clients, the ones listing the file first. When none is eligible, or every
  one answered `notOpen`, it reads the disk. A read that a client doesn't answer within 10 s fails the agent's
  request with an error ("the editor did not answer"); the host does not read the disk instead, since the buffer may
  differ.
- **Writes:** the host writes the disk only after **every** eligible client has answered `notOpen`. A client that
  had disconnected **before** the host sent it the request doesn't count. A client that answered with `{}` has
  written the file, and the host is done.
- **A write with an unknown outcome is never redone on disk.** When a client that was sent `ide/writeFile` doesn't
  answer within 30 s, or **its connection closes before it answers**, the client may have applied and saved the edit.
  The host sends `$/cancelRequest` (when the connection is still open) and fails the agent's `fs/write_text_file`
  with an error saying the outcome is unknown; it must not write over it. The next write to that path goes through
  the same routing again.

**Tools:**

- `ide/tool` has no fixed timeout. It runs until the client answers, the connection closes (liveness, §1), or the
  agent cancels the tool call, which the host passes on as `$/cancelRequest`. A tool that declared `timeoutMs` in
  `hello.ide.tools` and runs longer is cancelled and reported to the agent as **timed out**, never as "no IDE
  attached". Tools that wait for the user (confirmations, `propose_prompt`) declare no timeout.
- With no matching client, or when the routed client's connection closed during the call, IDE-only tools answer
  "no IDE attached" (4.6).

### 8.14 Catalogs (reserved for the config spec)

- `Snapshot.harnesses`: `HarnessSummary = {harnessId, name, available: boolean, unavailableReason?: string,
  presets: {presetId, label, isDefault: boolean}[]}`: enough to start a session; settings come from `harness/probe`
  (§8.5).
- `Snapshot.prompts`: `PromptSummary = {libraryPromptId, name, description?, source: 'builtin' | 'user' |
  'workspace', purpose?: 'review' | 'transform'}`: enough to run a library prompt.
- Event `catalog.changed` with `{catalog: 'harnesses' | 'prompts' | string, harnesses?: HarnessSummary[], prompts?:
  PromptSummary[]}`.
- Full catalog entries and their editing (`catalog/*` methods: harnesses, presets, MCP servers, prompts, managed
  settings, import on first connect) are defined by the config ownership spec (0.5, #399). In v1.0 the namespace is
  reserved: the host answers `catalog/*` with `-32601` until 0.5 adds them as a minor version.

## 9. Versioning and capabilities

### 9.1 Versions

- The protocol version is `MAJOR.MINOR`. The protocol package (3.1) carries a full semver; the patch part never
  reaches the wire.
- **Minor:** only additions: optional fields, methods, event types, enum values, variants, capabilities. **Major:**
  anything else (removed or renamed fields, changed meaning, new required fields).
- **Negotiation:** the client sends the newest version it speaks (`protocolVersion`) and the oldest
  (`minProtocolVersion`). The host supports at least its own minor and the one before. It picks the newest version
  both sides speak: `min(client newest, host newest)`, which must also be at least the client's oldest and the host's
  oldest. When the majors differ or no version fits, `hello` fails with `IncompatibleVersion`, data `{supported:
  {min: string, max: string}}`, and the extension's `auto` mode falls back to the embedded host with an update prompt
  (record 0002 §5).
- On a connection at an older minor, the host sends nothing that minor doesn't define: no newer fields, events or
  variants.

### 9.2 Capabilities

Optional features are named capabilities, independent of the version:

```ts
interface HostCapabilities {
  features: string[];                   // e.g. 'search', 'worktrees', 'files', 'quota', 'catalog.read'
  ideTools?: string[];                  // tools the host routes to ide clients
  _meta?: Record<string, unknown>;      // vendor capabilities go here or into features as '_x.…'
}
interface ClientCapabilities {
  features: string[];                   // e.g. 'images' (can render image blocks), 'terminalAuth' (§7.3)
  _meta?: Record<string, unknown>;
}
```

A method of a feature the host doesn't list fails with `-32601`. v1.0 host features: `search`, `worktrees`, `files`,
`quota`, `temporaryRuns`, `import`, `probe`. v1.0 client features: `images`, `terminalAuth`.

## 10. Host state, crash, restart and update

### 10.1 `ServerState`

```ts
interface ServerState {
  update?: { version: string };         // an update is available
  restart?: {                           // a restart was asked for and hasn't happened yet
    reason: 'update' | 'restart';
    version?: string;                   // for an update
    state: 'askingUser' | 'waitingForIdle';
    interactionId?: string;             // the restart interaction while askingUser
  };
  stopping?: { reason: 'idle' | 'update' | 'restart' | 'shutdown'; at: string };
}
```

Event `server.updated` with `{server: ServerState}`. Before a planned stop the host sends `server.updated` with
`stopping`, then closes connections. Clients reconnect and resume (§4.4); after the restart the run differs, so they
get a snapshot.

### 10.2 Crash or reboot

On start after an unplanned stop (or any stop with work in progress), the server (4.2):

- **Reopens every conversation idle.** It never continues a turn on its own. Sessions that had a connected agent
  reconnect through `session/resume` / `session/load` when a client opens them or sends a prompt, as today.
- **Marks what was interrupted** on each affected top-level session:

  ```ts
  interface Interrupted {
    at: string;                         // when the host stopped (last saved activity)
    turn: boolean;                      // a turn was running
    toolCallIds: string[];              // tool calls that were pending or in progress
    queuedPrompts: number;              // prompts moved to queue.returned
  }
  ```

  Interrupted tool calls keep their last status and show as interrupted. A `divider` item marks the restart in the
  transcript. `interrupted` is cleared by the session's next prompt or by `session/dismissInterrupted`.
- **Expires** every interaction that was pending (`resolution.by = {kind: 'host', reason: 'hostRestart'}`); a late
  answer is refused (§7.2).
- **Returns queued prompts** to `queue.returned`, with `maybeSent` on the one that was `accepted` or `requested`
  (§7.6). Handoffs that weren't acknowledged stay with their owner, whose 5-minute grace period counts from the
  restart. Nothing is sent until a user sends it.

### 10.3 Updates and restarts

- **Idle** means, as in record 0002 §4: no turn running, no pending interaction (including async questions and
  sign-ins) and no queued or sending prompt, on any session.
- `host/restart` when the host is idle restarts at once (`state: 'restarting'`; a `server.updated` with `stopping`
  goes out first).
- Otherwise it never stops work silently: it raises a host interaction of kind `restart` listing the running
  sessions and the numbers of pending interactions and queued prompts, offered to every `interactive` client with
  `admin`. It sets `ServerState.restart` to `askingUser` and answers `state: 'waiting'` with the `interactionId`. The
  first answer wins:
  - `now`, in this order: expires the pending interactions (`hostRestart`), then cancels the running turns, returns
    the queued prompts (§7.6), and restarts. Expiring first means those interactions end as `expired`, never as
    `cancelled` (§7.4).
  - `whenIdle` sets `restart.state = 'waitingForIdle'` and restarts once the host is idle.
  - `cancel` drops the request and clears `restart`.
- The desktop app (E5) is an ordinary client: it calls `host/restart` and answers the interaction like any other.

### 10.4 Embedded host

The embedded host speaks the same protocol. It has no crash recovery of its own beyond today's (sessions resume after
a reload), a new run on every window load, no `host/restart` (`-32601`), and no update or restart state.

## 11. Errors

Errors use JSON-RPC's `error` object. The JSON-RPC codes keep their meaning. Sunbeam's own codes lie outside the
ranges JSON-RPC and `vscode-jsonrpc` reserve (−32768 to −32000 and the LSP range −32899 to −32800), in −33000 to
−33999, and carry a stable name in `data.name`:

| Code | `data.name` | When | Extra `data` |
| --- | --- | --- | --- |
| -32600 | — | invalid request, message too large | |
| -32601 | — | unknown method, or a feature the host doesn't offer | |
| -32602 | — | params fail the schema, wrong answer kind, unknown option | `issues?` |
| -32603 | — | internal error | |
| -32800 | — | request cancelled | |
| -33001 | `NotInitialized` | a request before `hello` | |
| -33002 | `IncompatibleVersion` | §9.1 | `supported: {min, max}` |
| -33003 | `ScopeRequired` | the client lacks the scope | `scope` |
| -33004 | `RoleRequired` | the client lacks the role | `role` |
| -33005 | `InvalidState` | the request doesn't fit the current state (a second `hello`) | `reason` |
| -33006 | `ClientIdInUse` | §4.1 | |
| -33010 | `SessionNotFound` | | `sessionId` |
| -33011 | `SessionNotConnected` | the agent can't be reached or reconnected | `issue?` |
| -33012 | `NotSupported` | the agent or client lacks the capability (steering, delete, resume, terminal sign-in) | `capability` |
| -33020 | `InteractionNotFound` | | `interactionId` |
| -33021 | `InteractionNotPending` | §7.2 | `state`, `resolution` |
| -33030 | `PromptNotQueued` | §8.3 | `promptId` |
| -33040 | `AgentError` | the agent answered an ACP request with an error | `agentError: {code, message, data?}` |
| -33050 | `NotTrusted` | the folder isn't trusted (trust registry, 0.4; workspace trust in the embedded host) | `path` |
| -33051 | `OutsideRoots` | a path outside the session's roots | `path` |
| -33052 | `NotOwned` | a worktree or branch Sunbeam didn't create | `path` |
| -33053 | `WorktreeDirty` | §8.9 | `path`, `files` |
| -33054 | `WorktreeInUse` | §8.9 | `sessionIds` |
| -33055 | `StaleVersion` | a ranged read whose content changed since its first part (§8.10), or whose frozen copy is gone (§6.2) | |
| -33056 | `RequestOutcomeUnknown` | a retried start request that a crash left half done (§8.1) | `created` |
| -33060 | `HostStopping` | the host is stopping for an update or restart | |
| -33070 | `BlobNotFound` | an unknown or dropped `blobId` | `blobId` |

New codes are a minor change. Clients treat an unknown code by its `message`.

## 12. Vendor extensions

- **`_meta`** may appear on every object of this protocol, with ACP's rules: keys are reverse-DNS names
  (`com.example/name`); Sunbeam's own keys start with `dev.sunbeam/`; the root keys `traceparent`, `tracestate` and
  `baggage` are W3C trace context.
- **Methods, event types and capability features** starting with `_x.` are extensions:
  `_x.<reverse-dns>.<name>`, e.g. `_x.com.example.summarize`. Sunbeam's experiments use `_x.dev.sunbeam.…` until they
  are stable, then move into the protocol in a minor version (record 0002 §2).
- An unknown extension request gets `-32601`; an unknown extension notification or event is ignored.
- A host lists the extensions it serves in `HostCapabilities.features` or `_meta`.

## 13. Conformance

The conformance suite (3.4) runs against both hosts with the mock agent (ACP v1 and v2) and covers at least:

- **Handshake:** `hello` negotiation (matching, previous minor, a client whose oldest version is newer than the
  host's newest, incompatible major); roles withheld for missing scope, `ide` withheld without `read`; a client
  without `read` gets no snapshot and no events; a `hello` reusing another client's `clientId` is refused, and a
  same-client reconnect keeps no old subscriptions.
- **Scopes:** a `read` client gets a cached `harness/probe` result, and its `harness/probe` with `refresh: true` is
  refused with `ScopeRequired` and starts no agent.
- **Events:** snapshot, then events in `seq` order; a paged snapshot is consistent across its pages; resume within
  a run (events), across runs (snapshot), after the buffer was exceeded by count or bytes (snapshot); resubscribing;
  `sync/snapshot`, `session/subscribe` and `transcript/page` while text streams into a subscribed session lose and
  duplicate no text, and no event with a greater `seq` arrives before their result.
- **Transcripts:** items inserted after a tool call and removed steers reach subscribers; a page over the byte
  budget stops early but always returns an item; a cut item is read whole with `text/read`, a stub with
  `transcript/item`; streamed text after a cut fills the gap; terminal output read across a truncation and joined
  with overlapping events; a stub whose tool call is updated while it is read in parts still joins into valid JSON,
  and the update is applied afterwards.
- **Interactions:** two clients, first answer wins, the second gets `InteractionNotPending`; `interaction.resolved`
  names the answering client. An interaction raised with no client attached appears in the next client's first
  snapshot; it expires when the agent process stops; a late answer is refused. Terminal sign-in never calls
  `authenticate` and retries the blocked request.
- **Queue:** a repeated `promptId` is ignored, also after the prompt was handed back (`returned`); queued prompts
  are shared by two clients; `queue/claim` is won by one, repeats with its `handoffId` return the same prompts, the
  owner's late `queue/ack` still works until another client claims them after the grace period, and then answers
  `reassigned`; prompts returned after a claim go to the next claim; `takeOver` reassigns prompts of a connected
  owner; a retried `promptId` of a removed prompt answers `returned`; a handed-back prompt resent with a new
  `promptId` runs; a settings command answers `applied`; an unrelated agent update doesn't mark a prompt `received`.
- **Retries:** a repeated `session/create` or `prompts/run` with the same `requestId` starts one session; one that
  crashed after creating its worktree answers `RequestOutcomeUnknown` and the worktree shows in `worktree/list`.
- **Host restart** (server host): with a turn running the session comes back idle and `interrupted`, its interaction
  expired, its queue returned; a prompt accepted but not yet answered comes back with `maybeSent`; `host/restart` with
  only a pending async question asks first; `now` leaves interactions `expired`.
- **Worktrees:** removal closes idle sessions first and refuses while a turn runs; a branch merged into its recorded
  base is deleted, one merged only into its upstream is kept.
- **Files:** a paged read of a file, or of `files/lastEdit` after a newer edit, that changes between parts fails
  with `StaleVersion`; a multi-byte character at
  a part boundary is read whole.
- **IDE routing:** a write to a file open in a client that hasn't reported it yet, including the routed client of a
  worktree session outside its folders, goes to that client; a write that times out, or whose client disconnects
  after receiving it, is not redone on disk; a long tool isn't cut off by a fixed timeout.
- The in-memory transport with forced encode/decode passes the same suite.

## 14. Decided here

Small choices made in this spec (the issue's user decisions are in its header and on #397):

- ACP v2 shapes for every reused type, with v1 agents mapped up by the core, including diffs (large per-edit texts as
  blobs), sign-in methods and commands (§2).
- Host-minted Sunbeam session IDs, with the agent's ID kept as `acpSessionId`, which changes only when a never-prompted
  session starts fresh (§3).
- `namespace/verb` request names, as ACP and LSP use; events have dotted types inside one `events` notification.
- One `seq` counter per run for all events, with transcript events delivered only to subscribers (§4.4); no state for
  a client without `read`; results that carry a `seq` sit at exactly that place in the event stream.
- Snapshot inside the `hello` result, paged at 4 MiB; retention of at least 10,000 events and 10 minutes within a byte
  limit of at least 64 MiB.
- A reused `clientId` replaces a connection only for the same authenticated client, and carries nothing over.
- Blobs for binary data over 64 KiB (keeping the original block's `uri` and encoding); byte budgets (4 MiB) on every
  read that can grow, with `start` / `end` / `size` on every ranged read, a `version` for files and frozen copies
  for items read in parts; every transcript
  item and interaction bounded at 256 KiB (cut strings, or a stub) (§1, §1.1, §6.2, §8.10).
- Terminal output addressed by absolute UTF-8 byte offsets, with a defined rule for joining overlapping events
  (§6.5); streamed text carries its byte offset.
- Prompt acceptance saved before sending; `received` only on proof the agent took the prompt; every accepted
  `promptId` remembered, handed back or not; a new `promptId` for every send the user asks for; two-step handoff
  (`queue/ack`) with a 5-minute grace period, `reassigned` status and a user-chosen `takeOver` (§7.6).
- `requestId` on methods that start sessions or runs, saved before the work starts, with `RequestOutcomeUnknown` for
  work a crash left half done (§8.1).
- Terminal sign-in run by an `ide` client with the `terminalAuth` feature, which fetches the command and environment
  itself; the host then retries the blocked request and never calls `authenticate` for it (§7.3).
- `harness/probe` starts an agent only with `refresh` (`prompt` scope) and never raises an interaction;
  `session/listImportable` needs `prompt` and a trusted folder (§8.2, §8.5).
- `session/markViewed` names the turn end the client showed (§8.2).
- The `agent` diff scope uses the merge-base, filtered to the agent's files, as the Modified Files view does (§8.10).
- Worktree removal refuses while work runs, closes idle sessions first, and deletes the branch only when it is an
  ancestor of the recorded base (§8.9).
- IDE clients push their open documents (`ide/documentsChanged`) as a routing hint, answering record 0002's follow-up
  for 4.6; writes fall back to disk only after every eligible client, the session's routed client included, said
  `notOpen`, never after a timeout or a disconnect; IDE tools have per-tool timeouts only (§8.13).
- Host restarts are confirmed through an interaction of kind `restart` unless the host is idle in record 0002's sense;
  "restart now" expires interactions before it cancels turns (§10.3).
- Sunbeam error codes in −33000 to −33999, clear of JSON-RPC's and `vscode-jsonrpc`'s reserved ranges (§11).
- Scopes per method as record 0002 §8 implies, with `admin` for worktree removal, logs and restarts; the security
  spec (0.4) confirms or changes them.
