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
  - Requests that return data that can grow (file contents, patches, transcript pages, terminal output, long texts)
    take a byte budget and say when they cut (`truncated`), so a client fetches the rest with further requests.
  - Binary data larger than 64 KiB never travels inline in snapshots, events, transcript items or queued prompts: it
    is a **blob** (§1.1).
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
  `_meta["dev.sunbeam/blob"] = {type: 'image' | 'audio' | 'resource'}` naming the block it stands for. The host turns
  it back into the original block when it talks to the agent.
- `blob/read` — `{blobId, offset?: number, length?: number}` (default and maximum length 4 MiB) → `{data: string;
  offset: number; size: number; mimeType: string}`. Scope `read`.
- `blob/write` — `{blobId?: string, mimeType: string, offset: number, data: string, final: boolean}` → `{blobId}`.
  The first call (offset 0, no `blobId`) creates the blob; each call appends at most 4 MiB at `offset`; `final`
  closes it. A client sends images this way before it refers to them in `session/prompt`. Scope `prompt`.
- Blobs live as long as something refers to them (a transcript item, a queued prompt, the record of a sent prompt).
  An unreferenced blob the client wrote is dropped after one hour.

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
    per-edit diffs in chat). Texts over 64 KiB are left out of `_meta` and read with `files/lastEdit` (§8.10).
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
| `serverRunId` (`run`) | host | `run_` + 26 random Crockford base32 characters (128 bits) | one host process; new on every start |
| `seq` | host | integer ≥ 1, +1 per event | one run (§4.4) |
| `clientId` | client | UUID, kept across reconnects and reloads of the same client instance (a VS Code window keeps it in `workspaceState`; a phone in its app storage) | the client instance |
| `sessionId` | host | `ses_` + 26 random Crockford base32 characters (128 bits), for every session and subagent. The agent's own ID is `acpSessionId` (§5.2) | the conversation: kept when a session moves between hosts (4.10, 4.12) and saved in its record |
| `interactionId` | host | `int_` + 26 random Crockford base32 characters (128 bits); never a counter (#315) | forever: never reused, also across restarts |
| `promptId` | client | 1–128 characters of `[A-Za-z0-9_-]`, random (a UUID is fine); sent to v2 agents as `idempotencyKey` | the session (§7.6) |
| `requestId` | client | same form as `promptId` | 24 hours (§8.1) |
| `itemId` | host | opaque, unique within its session (e.g. `it_` + a number kept in the store) | the transcript (§6.3) |
| `blobId` | host | opaque | §1.1 |
| `workspaceKey` | client | §3.1 | the workspace |

- **Sunbeam session IDs, not ACP IDs.** ACP session IDs are unique only within one agent, and a host runs several
  harnesses, so the protocol never uses them as keys. The host keeps the mapping from `sessionId` to
  `(harnessId, acpSessionId)`. Records from before the protocol (today's `SessionRecord.id` is the ACP ID) get a
  `sessionId` the first time the core loads them (E2), which is then saved with the record.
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
  trailing separator. On Windows the drive letter is upper case.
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
  eventRetention: { events: number; seconds: number };   // §4.4
  resume: 'events' | 'snapshot' | 'none';   // what follows (§4.4); 'none' without the read scope
  snapshot?: Snapshot;                  // present when resume === 'snapshot'
  subscriptions?: { sessionId: string; status: 'resumed' | 'resubscribe' | 'unknown' }[];
  _meta?: Record<string, unknown>;
}
```

- **Roles and scopes** follow record 0002 §8: a role without its scope is granted, and the commands it can't use fail
  with `ScopeRequired`. `ide` is withheld without `approve` or on a remote transport; the client keeps its other
  roles. An unknown role is withheld with reason `unknown`. The embedded host grants its own window every role and
  every scope.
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
  _meta?: Record<string, unknown>;
}
```

- The snapshot holds no transcripts (§6) and no inline binary data (§1.1). It holds every session of the host, not
  only one workspace's; a window filters by `workspaceKey` itself (record 0002 §6).
- **Pending interactions are always in it**, including those raised while no client was attached (§7.4).
- A client MAY ask for a fresh snapshot at any time with `sync/snapshot` (result: `Snapshot`), for example after a
  reducer bug. The host sends every event up to the snapshot's `seq` before the result (§4.4, ordering). The client
  replaces its state with the snapshot and then drops **state events** with `seq` ≤ the snapshot's. Transcript events
  are not affected: they are checked against the `seq` of the subscription (§6.2), since the snapshot has no
  transcripts.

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
  result has already applied them. The same holds for the results of `sync/snapshot` and `session/subscribe`: every
  event with a lower `seq` the client may see has been sent before them.
- **Retention:** the host keeps the events of the current run in a buffer of at least the last 10,000 events and at
  least the last 10 minutes, whichever holds more, and announces its real values in `welcome.eventRetention`. The
  buffer is in memory only; a restart starts a new run.
- **Resume** (`hello.resumeFrom = {run, seq}`):
  - Same run, and every event after `seq` still in the buffer: `welcome.resume = 'events'`; the host then sends the
    events after `seq` that the client may see (including transcript events for the `subscriptions` it resubscribes),
    then live events.
  - Different run, or events after `seq` already dropped: `welcome.resume = 'snapshot'` with a full snapshot.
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
optional field; an omitted field is unchanged. `sessionId`, `acpSessionId` and `kind` never change. The host SHOULD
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
| `transcript/page` | `{sessionId, before: string /* itemId */, limit?: number}` | `TranscriptPage` | `read` |
| `transcript/text` | `{sessionId, itemId, path: (string \| number)[], offset: number, length?: number}` | `{text: string; offset: number; size: number}` | `read` |
| `terminal/output` | `{sessionId, terminalId, offset?: number, length?: number}` | `TerminalChunk` | `read` |

```ts
interface TranscriptPage {
  items: TranscriptItem[];              // oldest first; the last `limit` items, or those before `before`
  hasMore: boolean;                     // older items exist
  history: 'live' | 'replay' | 'cache'; // where the transcript came from (today's HistorySource)
  terminals: TerminalState[];           // terminals referenced by these items, output not included (§6.5)
}
```

- **Byte budget:** a page holds at most `limit` items and at most 4 MiB of JSON; the host stops early and sets
  `hasMore` when the next item would not fit. An item that alone is larger than 256 KiB has its long strings (text
  blocks, tool call `rawInput` / `rawOutput` serialized as text, content text) cut to 64 KiB each. The cut item carries
  `truncated: {path: (string | number)[], size: number}[]`, the JSON paths of the cut strings and their full sizes;
  `transcript/text` reads the rest of one of them (at most 4 MiB per call).
- `session/subscribe` returns the newest items and the `seq` at which they are consistent. The client applies
  transcript events for the session with a greater `seq` and drops those with a smaller or equal one. Subscribing
  twice returns a fresh page and a new `seq`; it is not an error.
- Subscriptions end with the connection. A resumed connection gets them back through `hello.subscriptions` (§4.4).

### 6.3 `TranscriptItem`

Each item carries its data, so a client needs no other map to render it:

```ts
type TranscriptItem = {
  itemId: string;
  at: string;
  truncated?: { path: (string | number)[]; size: number }[];   // §6.2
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
| `transcript.textAppended` | `sessionId`, `itemId`, `text: string` | streamed text added to the last text block of a `message` item (or a new text block when the last block isn't text) |
| `transcript.removed` | `sessionId`, `itemId` | the item is gone (a steer the agent didn't take, today's `removeMessage`) |
| `transcript.reset` | `sessionId`, `reason: 'replay' \| 'clear' \| 'reconnect' \| 'moved'` | the transcript was replaced; subscribers call `session/subscribe` again |
| `terminal.updated` | `sessionId`, `terminal: TerminalState` | a terminal's command, cwd, exit status or retained range changed |
| `terminal.output` | `sessionId`, `terminalId`, `start: number`, `end: number`, `data: string` | output appended: the bytes from `start` to `end` (§6.5) |

A `transcript.updated` whose item is larger than 256 KiB is cut as in §6.2. A `transcript.textAppended` carries at
most 64 KiB; longer text arrives as several events.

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
  truncated: boolean;                   // output before `start` that was asked for is gone
}
```

- **Offsets** are byte positions in the UTF-8 output since the terminal started (after the host's decoding), absolute
  and only growing: 0 is the first byte the terminal ever produced, whatever was dropped since.
- The host keeps at most `sunbeam.transcript.maxTerminalOutput` bytes per terminal and drops the oldest, moving
  `retainedStart` forward.
- `terminal/output` without `offset` reads from `retainedStart`; with an `offset` below `retainedStart` it reads from
  `retainedStart` and sets `truncated`. It returns at most `length` bytes (default and maximum 4 MiB); a client reads
  on from `end` until `end` equals `TerminalState.end`, then follows `terminal.output` events, ignoring any with
  `end` ≤ what it has.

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
        during: 'session' | 'create' | 'import' | 'probe'; reason?: string }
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
  | { kind: 'authentication'; methodId: string; terminalCompleted?: boolean }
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
  a headless host doesn't have. The host adds to each such method `_meta["dev.sunbeam/terminal"] = {command: string,
  args: string[], cwd: string}`: the harness's launch command with the method's `args`, to run with the method's
  `env`. Only a client with the `ide` role and the client feature `terminalAuth` (§9.2) may answer with a terminal
  method: it runs the command in its own terminal and answers `{kind: 'authentication', methodId, terminalCompleted:
  true}` once the command exited with code 0. The host then calls `authenticate` with that method. Other clients show
  terminal methods as unavailable ("Sign in from VS Code"). A terminal method chosen without `terminalAuth` fails with
  `NotSupported`.

### 7.4 Lifecycle

| From `pending` to | When | `resolution.by` |
| --- | --- | --- |
| `answered` | a client's answer was accepted | that client |
| `cancelled` | the turn was cancelled (`session/cancel`, archive, close), or the agent withdrew it (URL elicitation completed: `elicitation/complete`, or the ACP request was cancelled) | `host` with `turnCancelled` / `sessionClosed`, or `agent` |
| `expired` | the agent process that asked stopped (exit, crash, host restart) | `host` with `agentStopped` / `hostRestart` |

There is no timeout: an interaction never ends because time passed.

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
  client; it moves the stage to `requested` once the ACP request is out and to `received` when the agent reports an
  update after it. A host that stops while a prompt is `accepted` or `requested` doesn't know whether the agent got
  it: on restart that prompt goes to `returned` with `maybeSent: true` (§10.2), never sent again by itself.
- **Repeats are ignored.** The host remembers every `promptId` it accepted for a session (saved with the acceptance,
  across restarts) for at least 7 days and at least the last 1000 per session. A repeat returns the first call's
  result with `duplicate: true` and changes nothing; its content isn't compared. v2 agents get the `promptId` as
  `idempotencyKey`, so a repeat that reaches the agent after a lost answer is also ignored there.

**Handing prompts back:**

- When a turn is cancelled, the session disconnects, or the host restarts (§10.2), the queued prompts move to
  `returned` in order; the prompt that was being sent joins them with `maybeSent: true` when the agent may have it.
  Returned prompts are **never sent by themselves**.
- **Two-step handoff.** A client takes returned prompts with `queue/claim`, or one queued prompt with `queue/take`,
  giving a client-generated `handoffId`. The host marks the prompts with `handoff` (they stay in `returned`, a taken
  prompt moves there) and returns them. The client puts them into its composer, saves its draft, and then calls
  `queue/ack` with the `handoffId`; only then does the host remove them. Until the ack:
  - The same client repeating the call with the same `handoffId` gets the same prompts (a retry after a lost answer).
  - Another client gets nothing for them while the claiming client is connected. Once it has no open connection, the
    handoff lapses and any client may claim them (a window that closed before it saved its draft gives them back, as
    today's `handedDraft` does).
  - The saved handoff survives host restarts.
- **Resending a handed-back prompt.** The host forgets a `promptId` when it hands the prompt back, so it accepts that
  `promptId` once more without treating it as a repeat:
  - A client that sends the prompt **unchanged** MUST reuse its `promptId`. A v2 agent that already has a
    `maybeSent` prompt then ignores it by its `idempotencyKey`; a v1 agent may get it twice, which is why the
    composer says "may have been sent" (#316).
  - A client that sends it **edited** MUST use a new `promptId`, so a v2 agent doesn't drop the edit as a repeat of
    the original.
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
| `session/subscribe`, `session/unsubscribe`, `transcript/page`, `transcript/text`, `terminal/output` | §6.2 | | `read` |
| `blob/read`, `blob/write` | §1.1 | | `read`, `prompt` |

**Retrying methods that start something.** `session/create`, `session/duplicate`, `session/reset`,
`session/import` and `prompts/run` take a client-generated `requestId`. The host remembers each `requestId` with the
calling client and the result for at least 24 hours (saved, across restarts). A repeat from the same client returns
the first result (or, while the first call still runs, waits for it) and starts nothing new. `session/prompt` and the
queue methods are retried safely through `promptId` and `handoffId` instead.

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
| `session/markViewed` | `{sessionId, at?: string}` (below) | `{lastViewedTurnAt: string}` | `read` |
| `session/reconnect` | `{sessionId}` | `{}` | `prompt` |
| `session/close` | `{sessionId}` (stops the agent's session; the record stays) | `{}` | `prompt` |
| `session/delete` | `{sessionId}` (ACP delete where supported, then removes the record) | `{}` | `prompt` |
| `session/forget` | `{sessionId}` (removes the record only) | `{}` | `prompt` |
| `session/reset` | `{requestId, sessionId, firstPrompt?: {promptId, content, title?}}` (`/clear`: a new session in its place with the old one's start settings; `session.removed` with `replaced`) | `{sessionId; prompt?: PromptResult}` | as `session/create` with the settings it copies (below) |
| `session/duplicate` | `{requestId, sessionId, workspaceKey?}` (New session from this one: same harness, folder, preset and settings) | `{sessionId}` | as `session/create` with the settings it copies |
| `session/listImportable` | `{harnessId, cwd}` | `{sessions: {acpSessionId, title?, updatedAt?, cwd}[]}` | `read` |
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
  disposition: 'sent' | 'queued' | 'steered' | 'applied';   // 'applied': a settings command, no turn (below)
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
- **`session/markViewed`** only moves forward and never past the host's clock: the host sets `lastViewedTurnAt =
  max(current, min(at ?? now, now))`, using its own time `now`, and returns the value.

### 8.3 Queue

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `queue/remove` | `{sessionId, promptId}` (from `queued` or `returned`) | `{}` | `prompt` |
| `queue/take` | `{sessionId, promptId, handoffId}` (hands a queued prompt to this client to edit, §7.6) | `{prompt: QueuedPrompt}` | `prompt` |
| `queue/claim` | `{sessionId, handoffId}` (hands the returned prompts to this client, §7.6) | `{prompts: QueuedPrompt[]}` (empty when another connected client holds them) | `prompt` |
| `queue/ack` | `{sessionId, handoffId}` (the client saved them: the host removes them) | `{}` | `prompt` |
| `queue/steer` | `{sessionId, promptId}` (sends a queued prompt into the running turn) | `PromptResult` | `prompt` |

`queue/remove`, `queue/take` and `queue/steer` on a prompt that is no longer in the queue, or that another client is
being handed, fail with `PromptNotQueued`. `queue/ack` for an unknown `handoffId` succeeds and does nothing (a repeat).

### 8.4 Interactions

`interaction/answer` (§7.2).

### 8.5 Harness settings before a session

The New Session form shows a harness's models, modes and other options before any session exists. Today the
extension gets them by probing the agent (`HarnessProbes`); the host does the same.

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `harness/probe` | `{harnessId, presetId?: string, refresh?: boolean}` | `HarnessProbe` | `read` |

```ts
interface HarnessProbe {
  harnessId: string;
  presetId?: string;
  state: 'ready' | 'probing' | 'failed' | 'signInRequired';
  configOptions: acp.SessionConfigOption[];   // modes as category 'mode' (§2)
  commands: acp.AvailableCommand[];
  probedAt?: string;
  error?: string;
}
```

- The host answers from its cache; `refresh: true` (the form's Retry) probes again. While a probe runs, the result
  has `state: 'probing'` and the finished probe arrives as the state event `harness.probed` with `{probe:
  HarnessProbe}`.
- A probe that needs sign-in raises an `authentication` interaction with `during: 'probe'` and reports
  `signInRequired` until it is answered.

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
| `worktree/remove` | `{path, deleteBranch: boolean, force?: boolean}` | `{branch: 'deleted' \| 'kept' \| 'none'; keptReason?: 'unmerged' \| 'checkedOut' \| 'notOwned'}` | `admin` |

- A worktree with uncommitted or untracked changes is removed only with `force: true` (`git worktree remove
  --force`); without it the call fails with `WorktreeDirty` (data `{path, files: number}`) and removes nothing. A
  client asks the user a second time before it sends `force`, as today's cleanup does.
- `deleteBranch` deletes the branch Sunbeam created with the worktree only when it is merged (`git branch -d`);
  otherwise the branch is kept and the result says why.
- The host never removes a worktree or branch it did not create (`NotOwned`). Confirmation is the client's job: a
  client MUST ask the user before calling `worktree/remove`, `session/delete` or `session/forget`.

### 8.10 Modified files, diffs and file contents

`ModifiedFileSummary` (in `SessionSummary.modifiedFiles`): `{path, kind?: 'added' | 'modified' | 'deleted',
editCount, firstToolCallId?, lastToolCallId?, sources: string[]}`.

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `files/changes` | `{sessionId, scope: DiffScope}` | `{files: {path, oldPath?, kind: 'added' \| 'modified' \| 'deleted' \| 'renamed'}[]; base?: string /* commit */}` | `read` |
| `files/patch` | `{sessionId, scope: DiffScope, paths?: string[], offset?: number, length?: number}` | `{patch: string; offset: number; size: number; truncated: boolean}` (unified diff) | `read` |
| `files/read` | `{sessionId, path, at: FileVersion, offset?: number, length?: number}` | `{exists: boolean; size?: number; offset?: number; text?: string; data?: string; mimeType?: string; truncated?: boolean}` | `read` |
| `files/lastEdit` | `{sessionId, path}` | `{oldText?: string \| null; newText?: string; patch?: string; truncated?: boolean}` (the last per-edit texts, for per-edit diffs in chat; each cut at 4 MiB) | `read` |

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
- **Reading in parts:** `offset` and `length` count bytes; `length` defaults to, and is at most, 4 MiB. `files/read`
  returns `text` for UTF-8 text and `data` (base64) otherwise, `size` the whole file's size, and `truncated` when
  bytes remain after `offset + length`; a client reads on from the next offset. `files/patch` works the same way on
  the patch text.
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
| `ide/readFile` | `{sessionId, path, line?: number, limit?: number}` | `{text: string} \| {notOpen: true}` (the buffer, unsaved changes included) |
| `ide/writeFile` | `{sessionId, path, text: string}` | `{} \| {notOpen: true}` (through `WorkspaceEdit`, saved before it answers) |
| `ide/tool` | `{sessionId, tool: string, arguments: unknown}` | `{content: acp.ContentBlock[]; isError?: boolean}` (the MCP tool result) |

**Falling back to the host's file system:**

- **Reads:** when no client lists the file as open, or every client asked answers `notOpen`, the host reads the
  disk. A read that a client doesn't answer within 10 s fails the agent's request with an error ("the editor did not
  answer"); the host does not read the disk instead, since the buffer may differ.
- **Writes:** the host writes the disk only after **every** connected `ide` client whose folders contain the path (or
  that lists it as open) has answered `notOpen`, or has disconnected. A client that lists nothing for the file is
  still asked, so a document opened a moment ago is never overwritten on disk behind its editor.
- **A write that times out is never redone on disk.** If a client doesn't answer `ide/writeFile` within 30 s, the
  host sends `$/cancelRequest` and fails the agent's `fs/write_text_file` with an error saying the outcome is unknown.
  The client may still apply the edit; the host must not write over it. The next write to that path goes through the
  same routing again.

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
  (§7.6). Handoffs that weren't acknowledged stay as they were and lapse, since no client is connected yet. Nothing
  is sent until a user sends it.

### 10.3 Updates and restarts

- **Idle** means, as in record 0002 §4: no turn running, no pending interaction (including async questions and
  sign-ins) and no queued or sending prompt, on any session.
- `host/restart` when the host is idle restarts at once (`state: 'restarting'`; a `server.updated` with `stopping`
  goes out first).
- Otherwise it never stops work silently: it raises a host interaction of kind `restart` listing the running
  sessions and the numbers of pending interactions and queued prompts, offered to every `interactive` client with
  `admin`. It sets `ServerState.restart` to `askingUser` and answers `state: 'waiting'` with the `interactionId`. The
  first answer wins:
  - `now` cancels the running turns, expires the pending interactions (`hostRestart`), returns the queued prompts
    (§7.6), and restarts.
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
  host's newest, incompatible major); roles withheld for missing scope; a client without `read` gets no snapshot and
  no events; a `hello` reusing another client's `clientId` is refused, and a same-client reconnect keeps no old
  subscriptions.
- **Events:** snapshot, then events in `seq` order; resume within a run (events), across runs (snapshot), after the
  buffer was exceeded (snapshot); resubscribing; `sync/snapshot` while text streams into a subscribed session loses
  no text.
- **Transcripts:** items inserted after a tool call and removed steers reach subscribers; a page over the byte
  budget stops early; a cut item is read whole with `transcript/text`; terminal output read across a truncation.
- **Interactions:** two clients, first answer wins, the second gets `InteractionNotPending`; `interaction.resolved`
  names the answering client. An interaction raised with no client attached appears in the next client's first
  snapshot; it expires when the agent process stops; a late answer is refused.
- **Queue:** a repeated `promptId` is ignored; queued prompts are shared by two clients; `queue/claim` is won by one,
  repeats with its `handoffId` return the same prompts, and the prompts come back if that client disconnects before
  `queue/ack`; a taken prompt resent unchanged with its `promptId` is sent once, and an edited one with a new
  `promptId` is sent; a settings command answers `applied`.
- **Retries:** a repeated `session/create` or `prompts/run` with the same `requestId` starts one session.
- **Host restart** (server host): with a turn running the session comes back idle and `interrupted`, its interaction
  expired, its queue returned; a prompt accepted but not yet answered comes back with `maybeSent`; `host/restart` with
  only a pending async question asks first.
- **IDE routing:** a write to a file open in a client that hasn't reported it yet goes to that client; a timed-out
  write is not redone on disk; a long tool isn't cut off by a fixed timeout.
- The in-memory transport with forced encode/decode passes the same suite.

## 14. Decided here

Small choices made in this spec (the issue's user decisions are in its header and on #397):

- ACP v2 shapes for every reused type, with v1 agents mapped up by the core, including diffs, sign-in methods and
  commands (§2).
- Host-minted Sunbeam session IDs, with the agent's ID kept as `acpSessionId` (§3).
- `namespace/verb` request names, as ACP and LSP use; events have dotted types inside one `events` notification.
- One `seq` counter per run for all events, with transcript events delivered only to subscribers (§4.4); no state for
  a client without `read`.
- Snapshot inside the `hello` result; retention of at least 10,000 events and 10 minutes.
- A reused `clientId` replaces a connection only for the same authenticated client, and carries nothing over.
- Blobs for binary data over 64 KiB, and byte budgets (4 MiB) on every read that can grow (§1.1, §6.2, §8.10).
- Terminal output addressed by absolute UTF-8 byte offsets (§6.5).
- Prompt acceptance saved before sending; two-step handoff of returned and taken prompts (`queue/ack`); a handed-back
  `promptId` is reused only for an unchanged resend (§7.6).
- `requestId` on methods that start sessions or runs (§8.1).
- Terminal sign-in run by an `ide` client with the `terminalAuth` feature (§7.3).
- The `agent` diff scope uses the merge-base, filtered to the agent's files, as the Modified Files view does (§8.10).
- IDE clients push their open documents (`ide/documentsChanged`) as a routing hint, answering record 0002's follow-up
  for 4.6; writes fall back to disk only after every eligible client said `notOpen`, never after a timeout; IDE tools
  have per-tool timeouts only (§8.13).
- Host restarts are confirmed through an interaction of kind `restart` unless the host is idle in record 0002's sense
  (§10.3).
- Sunbeam error codes in −33000 to −33999, clear of JSON-RPC's and `vscode-jsonrpc`'s reserved ranges (§11).
- Scopes per method as record 0002 §8 implies, with `admin` for worktree removal, logs and restarts; the security
  spec (0.4) confirms or changes them.
