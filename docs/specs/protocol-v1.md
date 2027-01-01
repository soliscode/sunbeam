# Sunbeam protocol v1

- **Status:** Draft for review, 2026-12-31
- **Issue:** #397 (roadmap task 0.3)
- **Builds on:** roadmap #318 §3.3–§3.5; decision record [0002](../decisions/0002-hosts-and-clients.md) (hosts,
  clients, roles, workspace key); #315 (unique interaction IDs); #316 (saved prompt queue)
- **Used by:** 3.1 (zod schemas, JSON Schema export), 3.2 (client SDK), 3.3 (protocol host), 3.4 (conformance suite),
  3.6 (generated docs)
- **Not in this spec:** authentication, scopes per command and pairing (security spec, 0.4, #398); catalog entries and
  their editing (config ownership spec, 0.5, #399). Their places in the protocol are reserved here (§4.3, §8.13).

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
  | WebSocket (localhost, and inside the encrypted relay channel, E6) | web test client, remote clients | one JSON-RPC message per text frame, no headers. `vscode-jsonrpc` has no WebSocket reader or writer; the SDK provides one on `AbstractMessageReader` / `AbstractMessageWriter` (3.2) |

- **Message size:** a host MUST accept messages up to 16 MiB and MAY refuse larger ones (error `-32600`). Large data
  (file contents, transcript pages, images) is fetched with requests that page or take a limit, never pushed whole.
- **Values:**
  - Times: ISO 8601 strings in UTC with milliseconds (`2026-12-31T14:46:52.123Z`).
  - Paths: absolute paths in the host machine's native form. The protocol never uses `file:` URIs for paths.
  - Binary data: base64 strings without a `data:` prefix, with a separate `mimeType`.
  - IDs minted by the host (interactions, transcript items, runs) are opaque strings; clients compare them only for
    equality.
  - An omitted optional field and `null` mean the same thing, except in patches (§5.3), where `null` clears a value.
- **Unknown input is tolerated.** A receiver MUST ignore object fields it doesn't know, MUST keep and show in a
  generic way (or skip) enum values, union variants, event types and content types it doesn't know, and MUST NOT fail
  the whole message because of them. This mirrors the ACP v2 rule for open enums, and the core's rule for unknown ACP
  updates (logged and ignored, never thrown).
- **Cancellation:** `$/cancelRequest` (from `vscode-jsonrpc`) is honored for long requests (transcript pages, file
  reads, search). A cancelled request answers with `-32800`.

## 2. ACP types reused

Content, tool calls, plans, permission options, config options and elicitations travel in ACP's own shapes, so a client
that renders ACP renders Sunbeam (roadmap §3.4).

- **Version:** the protocol uses the **ACP v2 schema** types, taken from `@agentclientprotocol/sdk`
  (`dist/v2/schema`; 2.13.2 at the time of writing). The protocol package (3.1) pins the SDK version; moving it to a
  newer ACP schema is a minor protocol change when it only adds fields or variants, and a major one otherwise.
- **Why v2, with v1 agents too:** v2 has open enums and unions (`_`-prefixed custom values, unknown variants), IDs on
  user messages, an idempotency key on prompts and modes as a config option. The core already reduces v1 and v2 to
  one model (its adapters); the protocol host maps that model to v2 shapes. For v1 agents:
  - A v1 `SessionModeState` becomes a config option of category `mode` whose choices are the modes;
    `session/setConfigOption` on it is sent to the agent as v1 `session/set_mode`.
  - A v1 `session/request_permission` becomes the v2 request shape: its `toolCall` becomes `subject: {type:
    "tool_call", …}` and its title the tool call's title.
  - A v1 `tool_call` becomes a `ToolCallUpdate` with every known field set; v1 `plan` becomes a `PlanUpdateContent`
    of type `items` with `planId` `__legacy`.
  - v1 `SessionConfigOption.id` is sent as `configId`.
- **Types used, by their ACP v2 names:** `ContentBlock`, `ToolCallUpdate` (with `ToolCallContent`,
  `ToolCallLocation`, `ToolCallStatus`, `ToolKind`), `PlanUpdateContent` and `PlanEntry`, `PermissionOption`,
  `SessionConfigOption`, `CreateElicitationRequest` and `CreateElicitationResponse`, `AuthMethod`, `AvailableCommand`
  and `Cost`. Stop reasons are ACP's strings (v2 `IdleStateUpdate.stopReason`: `end_turn`, `max_tokens`,
  `max_turn_requests`, `refusal`, `cancelled`, `error`, or `_`-prefixed custom values). Where this spec writes
  `acp.X`, it means ACP v2's type `X`. Sunbeam never adds fields at the root of an ACP type; its own data goes next to
  it (for example `shellChanges` on a `toolCall` transcript item, §6.3) or into `_meta` under `dev.sunbeam/…` keys.

## 3. Identity

| ID | Minted by | Form | Lifetime |
| --- | --- | --- | --- |
| `hostId` | host | UUID. The server keeps it in its store; an embedded host generates one per window and keeps it in `workspaceState` | as long as the store |
| `serverRunId` (`run`) | host | `run_` + 26 random Crockford base32 characters (128 bits) | one host process; new on every start |
| `seq` | host | integer ≥ 1, +1 per event | one run (§4.4) |
| `clientId` | client | UUID, kept across reconnects and reloads of the same client instance (a VS Code window keeps it in `workspaceState`; a phone in its app storage) | the client instance |
| `sessionId` | agent | the ACP session ID (as today's `SessionRecord.id`); subagents use their ACP child session ID | the conversation, also across moves between hosts |
| `interactionId` | host | `int_` + 26 random Crockford base32 characters (128 bits); never a counter (#315) | forever: never reused, also across restarts |
| `promptId` | client | 1–128 characters of `[A-Za-z0-9_-]`, random (a UUID is fine); sent to v2 agents as `idempotencyKey` | the session |
| `itemId` | host | opaque, unique within its session (e.g. `it_` + a number kept in the store) | the transcript (§6.3) |
| `workspaceKey` | client | §3.1 | the workspace |

A client that holds connections to two hosts (record 0002 §5) identifies a session by `(hostId, sessionId)`.

### 3.1 Workspace key

The key tells which window a session belongs to (record 0002 §6). It is an opaque string to the host, compared only
for equality, at most 4096 characters. Clients build it with one rule, provided by the SDK (`workspaceKey()`):

| Window | Key |
| --- | --- |
| A saved multi-root workspace (a `.code-workspace` file) | `file:` + the workspace file's path |
| One or more folders, no workspace file (including an untitled multi-root workspace) | `folders:` + the JSON array of the folder paths, sorted by code point, e.g. `folders:["/Users/u/dev/app"]` |
| No folder | `window:` + a UUID generated for the window and kept in its `workspaceState` |
| The `sunbeam` CLI and other clients that run in a folder | `folders:` + the JSON array holding one path: the **main working tree** of the git repository that contains the current directory (the parent of `git rev-parse --git-common-dir`), or the current directory outside git. `--workspace <key or .code-workspace path>` overrides it |

- **Paths are normalized** before they go into a key: `fs.realpath.native` (symlinks resolved, on-disk case), no
  trailing separator. On Windows the drive letter is upper case.
- The main working tree, not the worktree, is used for the CLI so that a CLI session in a linked worktree shows in the
  window that opened the repository, like the worktree sessions that window starts itself.
- **A renamed or moved workspace gets a new key.** Its earlier sessions keep the old key and show only in the
  dashboard (4.8), which offers to open their working directory. No re-keying in v1.
- A key is optional on `session/create`; a session without one shows in no window's list (record 0002 §6).

## 4. Connection lifecycle

### 4.1 `hello` → welcome

The first message a client sends MUST be the request `hello`. Any other request before it fails with
`NotInitialized`. A second `hello` on the same connection fails with `InvalidState`.

```ts
// hello params
interface Hello {
  protocolVersion: string;              // "1.0": the newest minor version the client speaks (§9)
  client: {
    clientId: string;
    name: string;                       // shown to users: "VS Code — sunbeam", "Pixel 9"
    kind: 'vscode' | 'cli' | 'web' | 'mobile' | 'jetbrains' | 'eclipse' | string;
    version: string;                    // the client's own version
  };
  roles: Role[];                        // 'viewer' | 'interactive' | 'ide' | 'notifications' | string
  capabilities?: ClientCapabilities;    // §9.2
  auth?: unknown;                       // reserved: defined by the security spec (0.4)
  ide?: IdeHello;                       // required with role 'ide' (§8.12)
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
  resume: 'events' | 'snapshot';        // what follows (§4.4)
  snapshot?: Snapshot;                  // present when resume === 'snapshot'
  subscriptions?: { sessionId: string; status: 'resumed' | 'resubscribe' | 'unknown' }[];
  _meta?: Record<string, unknown>;
}
```

- **Roles and scopes** follow record 0002 §8: a role without its scope is granted, and the commands it can't use fail
  with `ScopeRequired`. `ide` is withheld without `approve` or on a remote transport; the client keeps its other
  roles. An unknown role is withheld with reason `unknown`. The embedded host grants its own window every role and
  every scope.
- **One connection per client instance.** A `hello` with a `clientId` that already has an open connection closes the
  older connection (a reloaded window whose old socket lingers). Its subscriptions and `ide` routing move to the new
  one.
- **Closing:** either side may close the transport. There is no goodbye message. The host keeps nothing per client
  beyond the event buffer (§4.4) and the audit record.

### 4.2 Snapshot

```ts
interface Snapshot {
  seq: number;                          // the snapshot includes every event up to and including seq
  sessions: SessionSummary[];           // every session and subagent of the host (§5.2)
  interactions: Interaction[];          // every interaction whose state is 'pending' (§7)
  harnesses: HarnessSummary[];          // §8.13
  prompts: PromptSummary[];             // library prompts a client can run (§8.13)
  server: ServerState;                  // §10
  _meta?: Record<string, unknown>;
}
```

- The snapshot holds no transcripts (§6). It holds every session of the host, not only one workspace's; a window
  filters by `workspaceKey` itself (record 0002 §6).
- **Pending interactions are always in it**, including those raised while no client was attached (§7.4).
- A client MAY ask for a fresh snapshot at any time with `sync/snapshot` (result: `Snapshot`), for example after a
  reducer bug. Events keep flowing; the client drops those with `seq` ≤ the snapshot's.

### 4.3 Reserved for the security spec

- `hello.auth` and any challenge/response before `welcome` (0.4 may add a request `auth/…` that is allowed before
  `hello` completes).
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
  type: string;                         // §5.3, §6.4, §7.5, §10
  _meta?: Record<string, unknown>;
}
```

- **`seq` is global to the run**: one counter for all sessions and all event types, +1 per event, never reused
  within a run, starting again at 1 with a new run. A client receives the subset it may see: every **state event**
  (§5.3, §7.5, §10), and **transcript events** (§6.4) only for the sessions it subscribed to. Gaps in the numbers a
  client sees are therefore normal and never mean loss: a connection is a reliable, ordered stream.
- **Batching:** the host MAY put several events into one `events` notification (it SHOULD batch streaming chunks, at
  most every 50 ms per session). It never splits one event.
- **Ordering:** a request's result is sent after the events that its effect caused, so a client that receives the
  result has already applied them.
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
  sessionId: string;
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
    stopReason?: string;                // ACP stop reason: end_turn, max_tokens, max_turn_requests, refusal, cancelled, error, or custom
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
  modifiedFiles: ModifiedFileSummary[]; // §8.9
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
  setup?: {                             // known once connected
    agentInstructions?: { status: 'sent' | 'unsupported' | 'off'; text?: string };
    mcp?: { sent: { name: string; transport: string; source: string }[]; skipped: { name: string; reason: string }[] };
    startPresetId?: string;
    startConfigOptions?: { configId: string; value: string | boolean }[];
    startMcpServers?: string[];
  };
  _meta?: Record<string, unknown>;
}
```

`TemporaryInfo`, `DelegateInfo` and `QuotaSnapshot` are today's types in `src/model/types.ts` and `src/acp/types.ts`,
with `QuotaSnapshot.receivedAt` as an ISO time instead of epoch milliseconds. The protocol package (3.1) copies them
into its schemas; after that the core uses the protocol's definitions.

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
optional field; an omitted field is unchanged. `sessionId` and `kind` never change. The host SHOULD coalesce
frequent changes (usage, `lastSeenAt`) to at most one `session.updated` per session per second.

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
| `terminal/output` | `{sessionId, terminalId, offset?: number}` | `{data: string; offset: number; truncated: boolean}` | `read` |

```ts
interface TranscriptPage {
  items: TranscriptItem[];              // oldest first; the last `limit` items, or those before `before`
  hasMore: boolean;                     // older items exist
  history: 'live' | 'replay' | 'cache'; // where the transcript came from (today's HistorySource)
  terminals: TerminalState[];           // terminals referenced by these items, output not included (§6.5)
}
```

- `session/subscribe` returns the newest items and the `seq` at which they are consistent. Transcript events for
  the session with a greater `seq` follow. Subscribing twice returns a fresh page; it is not an error.
- Subscriptions end with the connection. A resumed connection gets them back through `hello.subscriptions` (§4.4).

### 6.3 `TranscriptItem`

Each item carries its data, so a client needs no other map to render it:

```ts
type TranscriptItem = { itemId: string; at: string } & (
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
package. Message text travels as `ContentBlock[]` (text blocks for streamed text; attachments as `resource_link`,
`resource` or `image` blocks), replacing today's `text` + `attachments`.

### 6.4 Transcript events (subscribers only)

| Event `type` | Fields | Meaning |
| --- | --- | --- |
| `transcript.appended` | `sessionId`, `item: TranscriptItem` | a new item at the end |
| `transcript.updated` | `sessionId`, `itemId`, `item: TranscriptItem` | the item replaced whole (a tool call's status, a plan, an interaction's outcome) |
| `transcript.textAppended` | `sessionId`, `itemId`, `text: string` | streamed text added to the last text block of a `message` item (or a new text block when the last block isn't text) |
| `transcript.reset` | `sessionId`, `reason: 'replay' \| 'clear' \| 'reconnect' \| 'moved'` | the transcript was replaced; subscribers call `session/subscribe` again |
| `terminal.updated` | `sessionId`, `terminal: TerminalState` | a terminal's command, cwd or exit status changed |
| `terminal.output` | `sessionId`, `terminalId`, `data: string`, `offset: number` | output appended at `offset` (UTF-8 text, after the host's decoding) |

### 6.5 `TerminalState`

Today's `TerminalState` without `output`: `{terminalId, command?, cwd?, exitStatus?, canCancel?, stale?, earlier?,
label?, outputLength: number, truncated: boolean}`. Output is fetched with `terminal/output` and then followed through
`terminal.output` events. The host keeps at most `sunbeam.transcript.maxTerminalOutput` characters per terminal and
sets `truncated` when it dropped the start.

## 7. Interactions

An **interaction** is a request from an agent, or from the host, that waits for a person: a permission request, an
elicitation, a sign-in method choice, or a restart confirmation (§10.3).

### 7.1 Shape

```ts
interface Interaction {
  interactionId: string;                // int_… (§3), never reused
  sessionId?: string;                   // the node that asked; absent for host interactions (§10.3)
  kind: 'permission' | 'elicitation' | 'authentication' | 'restart' | string;
  createdAt: string;
  async?: boolean;                      // a non-blocking question (#84): the turn keeps running
  state: 'pending' | 'answered' | 'cancelled' | 'expired';
  request:
    | { kind: 'permission'; title: string; description?: string; toolCallId?: string;
        toolCall?: acp.ToolCallUpdate; options: acp.PermissionOption[] }
    | { kind: 'elicitation'; elicitation: acp.CreateElicitationRequest }
    | { kind: 'authentication'; methods: acp.AuthMethod[]; reason?: string }
    | { kind: 'restart'; reason: 'update' | 'restart'; version?: string; runningSessions: string[] };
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
  | { kind: 'authentication'; methodId: string } | { kind: 'authentication'; cancelled: true }
  | { kind: 'restart'; choice: 'now' | 'whenIdle' | 'cancel' };
```

- **Scope:** `approve` for `permission`, `elicitation` and `authentication`; `admin` for `restart`. The client must
  also hold the `interactive` role (`RoleRequired`).
- **First answer wins.** The host handles answers to one interaction one at a time. The first valid answer sets the
  state to `answered`; the host passes it to the agent and sends `interaction.resolved` to every client.
- **Stale answers are refused** with `InteractionNotPending` (data: `{state, resolution}`) when the interaction is
  `answered`, `cancelled` or `expired`, and with `InteractionNotFound` for an ID the host never issued. Because IDs
  are never reused, a late "Allow" can never land on a newer request (#315).
- An answer whose `kind` doesn't match, or an `optionId` not among the options, fails with `-32602`.
- Every answer is written to the audit log with the answering client (0.4).

### 7.3 Lifecycle

| From `pending` to | When | `resolution.by` |
| --- | --- | --- |
| `answered` | a client's answer was accepted | that client |
| `cancelled` | the turn was cancelled (`session/cancel`, archive, close), or the agent withdrew it (URL elicitation completed: `elicitation/complete`, or the ACP request was cancelled) | `host` with `turnCancelled` / `sessionClosed`, or `agent` |
| `expired` | the agent process that asked stopped (exit, crash, host restart) | `host` with `agentStopped` / `hostRestart` |

There is no timeout: an interaction never ends because time passed.

### 7.4 With nobody connected

- A pending interaction waits **with no time limit** and is **never approved, declined or cancelled by default**.
- It is part of the **first snapshot** any client gets (`Snapshot.interactions`) and of the session's
  `pendingInteractionIds`.
- The host keeps running while it waits: a pending interaction blocks idle shutdown (record 0002 §4).
- It ends only as §7.3 lists: answered, cancelled with its turn, or expired when the asking agent stops.
- The server saves pending interactions (4.2) so that after a crash it can show them as expired (§10.2) rather than
  losing them.

### 7.5 Interaction events (state events, every client)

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
  content: acp.ContentBlock[];
  title?: string;                       // a generated prompt's name (#231)
  addedAt: string;
  addedBy: ClientRef;
  droppedImages?: string[];             // images that didn't survive a restart (#316)
  maybeSent?: boolean;                  // it was being sent when the host stopped (#316)
}
interface PromptQueueState {
  queued: QueuedPrompt[];               // waiting for the current turn to end, oldest first
  sending?: { promptId: string; stage: 'requested' | 'received' };
  returned: QueuedPrompt[];             // handed back, never sent by themselves (§7.6 rules)
}
```

Event (state event, every client): `queue.changed` with `sessionId` and `queue: PromptQueueState` (replaced whole; it
is small).

Rules:

- **`session/prompt`** (§8.2) with a new `promptId`: sent at once when the session is idle; added to `queued` when a
  turn runs (or `mode: 'steer'` sends it into the running turn). When the turn ends, the host sends the oldest queued
  prompt, as today (#47).
- **Repeats are ignored.** The host remembers every `promptId` it accepted for a session (saved with the queue,
  across restarts) for at least 7 days and at least the last 1000 per session. A repeat returns the first call's
  result with `duplicate: true` and changes nothing; its content isn't compared. v2 agents get the `promptId` as
  `idempotencyKey`, so a repeat that reaches the agent after a lost answer is also ignored there.
- **Returned prompts:** when a turn is cancelled, the session disconnects, or the host restarts (§10.2), the queued
  prompts move to `returned` in order; the prompt that was being sent joins them with `maybeSent: true` when the agent
  may have it. Returned prompts are **never sent by themselves**. A client takes them into its composer with
  `queue/claim` (first call wins; the others get an empty result), or the user discards them with `queue/remove`.
- The user message a queued prompt becomes carries its `promptId` (`TranscriptItem` `message.promptId`), so clients
  can match it.

## 8. Methods

All methods are requests from the client to the host unless marked **host → client**. The **scope** column follows
record 0002 §8; the security spec (0.4) is authoritative. Every method needs a completed `hello`.

Common errors, in addition to those listed per method: `SessionNotFound`, `ScopeRequired`, `RoleRequired`,
`NotSupported` (the agent lacks the capability), `SessionNotConnected`, `AgentError` (§11).

### 8.1 Sync

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `hello` | `Hello` | `Welcome` | — |
| `sync/snapshot` | `{}` | `Snapshot` | `read` |
| `session/subscribe`, `session/unsubscribe`, `transcript/page`, `terminal/output` | §6.2 | | `read` |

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
| `session/markViewed` | `{sessionId, at?: string}` | `{}` | `read` |
| `session/reconnect` | `{sessionId}` | `{}` | `prompt` |
| `session/close` | `{sessionId}` (stops the agent's session; the record stays) | `{}` | `prompt` |
| `session/delete` | `{sessionId}` (ACP delete where supported, then removes the record) | `{}` | `prompt` |
| `session/forget` | `{sessionId}` (removes the record only) | `{}` | `prompt` |
| `session/reset` | `{sessionId, firstPrompt?: {promptId, content}}` (`/clear`: a new session in its place; `session.removed` with `replaced`) | `{sessionId}` | `prompt` |
| `session/duplicate` | `{sessionId, workspaceKey?}` (New session from this one: same harness, folder, preset and settings) | `{sessionId}` | as `session/create` |
| `session/listImportable` | `{harnessId, cwd}` | `{sessions: {sessionId, title?, updatedAt?, cwd}[]}` | `read` |
| `session/import` | `{harnessId, sessionId, cwd, workspaceKey?, title?}` | `{sessionId}` | `prompt` |
| `subagent/remove` | `{sessionId}` (a finished subagent's node) | `{}` | `prompt` |
| `session/dismissInterrupted` | `{sessionId}` (§10.2) | `{}` | `prompt` |

```ts
interface SessionCreate {
  harnessId: string;
  cwd: string;
  additionalDirectories?: string[];
  workspaceKey?: string;
  title?: string;                       // a fixed title (#34)
  presetId?: string;
  configOptions?: { configId: string; value: string | boolean }[];
  mcpServers?: string[] | null;         // the Custom list by name; null or absent: Default (#159)
  remoteControl?: boolean;              // #222
  worktree?: { branch: string; base: string; path?: string };   // a new worktree for the session (§8.8)
  firstPrompt?: { promptId: string; content: acp.ContentBlock[]; title?: string };
}
type PromptResult = {
  promptId: string;
  disposition: 'sent' | 'queued' | 'steered';
  duplicate?: boolean;                  // a repeat of an accepted promptId (§7.6)
};
```

- **`session/create` beyond the allowlist** (record 0002 §8): a preset whose permission mode differs from the
  harness default, one with `_meta` or startup commands, or an initial config option whose category isn't in the
  allowlist or isn't known yet needs `approve`. A client with only `prompt` gets `ScopeRequired`; the host does not
  silently drop the settings.
- **Settings commands in prompts** (`/model x`, `/effort x`, `/mode x`, `/fast on`, #56): the host recognizes them as
  today (`settingsCommand`) and checks them as the `session/setConfigOption` they become.
- `session/prompt` on a session that is not connected reconnects it first, as today; on a session whose host can't
  run it fails with `SessionNotConnected`.
- `mode: 'steer'` on an idle session sends the prompt as a normal turn; on an agent without steering it fails with
  `NotSupported`.

### 8.3 Queue

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `queue/remove` | `{sessionId, promptId}` (from `queued` or `returned`) | `{}` | `prompt` |
| `queue/take` | `{sessionId, promptId}` (removes a queued prompt and returns it, to edit in the composer) | `{prompt: QueuedPrompt}` | `prompt` |
| `queue/steer` | `{sessionId, promptId}` (sends a queued prompt into the running turn) | `PromptResult` | `prompt` |
| `queue/claim` | `{sessionId}` | `{prompts: QueuedPrompt[]}` (empty when another client claimed them) | `prompt` |

`queue/remove`, `queue/take` and `queue/steer` on a prompt that is no longer in the queue fail with `PromptNotQueued`.

### 8.4 Interactions

`interaction/answer` (§7.2).

### 8.5 Temporary runs and reviews

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `prompts/run` | `{originSessionId, libraryPromptId, harnessId?, presetId?, input?: {text: string; uri?: string}, variables?: Record<string, string>}` | `{runId, sessionId?}` | `prompt`; as `session/create` for the preset |
| `temporary/cancel` | `{sessionId}` | `{}` | `prompt` |

Delegate sessions (#29) are started by agents through the Sunbeam MCP tools, not by clients; clients see them as
sessions with `delegate` set. Reviews (Review branch, Review changes, the committee) are prompts from the library run
as `session/prompt` or `prompts/run`; their findings are transcript items.

### 8.6 Search and turn summaries

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `search/transcripts` | `{query: string, limit?: number, sessionIds?: string[]}` | `{hits: {sessionId, itemId, snippet: string, at: string}[]}` | `read` |

Turn summaries are part of `turnEnd` items (§6.3).

### 8.7 Quota

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `quota/refresh` | `{sessionId}` | `{quota?: QuotaSnapshot}` | `read` |

### 8.8 Worktrees

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `worktree/list` | `{repo?: string}` | `{worktrees: {path, branch?, repo, sessionIds: string[], dirty: boolean, merged?: boolean}[]}` (only worktrees Sunbeam created) | `read` |
| `worktree/remove` | `{path, deleteBranch: boolean}` | `{}` | `admin` |

The host never removes a worktree or branch it did not create (`NotOwned`). Confirmation is the client's job: a
client MUST ask the user before calling `worktree/remove`, `session/delete` or `session/forget`.

### 8.9 Modified files, diffs and file contents

`ModifiedFileSummary` (in `SessionSummary.modifiedFiles`): `{path, kind?: 'added' | 'modified' | 'deleted',
editCount, firstToolCallId?, lastToolCallId?, sources: string[]}`.

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `files/changes` | `{sessionId, scope: DiffScope}` | `{files: {path, oldPath?, kind: 'added' \| 'modified' \| 'deleted' \| 'renamed'}[]; base?: string /* commit */}` | `read` |
| `files/patch` | `{sessionId, scope: DiffScope, paths?: string[]}` | `{patch: string /* unified diff */}` | `read` |
| `files/read` | `{sessionId, path, at: FileVersion}` | `{exists: boolean; text?: string; data?: string; mimeType?: string}` (`text` for UTF-8 text, `data` base64 otherwise) | `read` |
| `files/lastEdit` | `{sessionId, path}` | `{oldText?: string \| null; newText?: string; patch?: string}` (the last per-edit texts, for per-edit diffs in chat) | `read` |

```ts
type DiffScope = 'branch' | 'agent' | 'uncommitted' | 'lastTurn' | { commit: string };
type FileVersion = 'mergeBase' | 'start' | 'head' | 'working' | { commit: string } | { shellBefore: string /* toolCallId */ } | { shellAfter: string };
```

- `branch`: merge-base of `baseRef` and the working tree (overview §7). `agent`: the session's modified files against
  its `startCommit`. `lastTurn`: the files of the last turn's summary.
- Paths MUST be inside the session's roots (cwd and `additionalDirectories`) or the git repository of the cwd
  (`OutsideRoots`).
- VS Code's `sunbeam-edit:` documents read through `files/read` (record 0002 §9).

### 8.10 Logs

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `log/read` | `{kind: 'protocol' \| 'host', sessionId?: string, after?: string /* cursor */, limit?: number}` | `{entries: {at, level, text}[]; cursor: string}` (secrets redacted, as in today's logs) | `admin` |

### 8.11 Host

| Method | Params | Result | Scope |
| --- | --- | --- | --- |
| `host/restart` | `{reason: 'update' \| 'restart', version?: string}` | `{state: 'restarting' \| 'waiting'; interactionId?: string}` (§10.3) | `admin` |

### 8.12 IDE routing (`ide` role)

A client with the `ide` role describes its workspace in `hello.ide` and keeps its open documents current:

```ts
interface IdeHello {
  workspaceKey: string;
  folders: string[];                    // normalized like §3.1
  openDocuments: string[];              // paths open in editors (dirty or not)
  tools: string[];                      // the IDE tools it serves (today's ide/, browser/ and ui/ MCP tools)
}
```

- `ide/documentsChanged` (**notification**, client → host): `{openDocuments: string[]}`, replaced whole; sent when
  the set changes (debounced to 200 ms). This settles record 0002's follow-up for 4.6 in favour of a pushed list: the
  host picks the client for an `fs` request without a round trip to each client.
- Routing follows record 0002 §8: IDE tools go to the client with the session's workspace key, else to one whose
  folders contain the cwd; `fs` requests go to the client that has the file open (the routed client first), else to
  the host's own file system.

Requests **host → client** (the client answers them):

| Method | Params | Result |
| --- | --- | --- |
| `ide/readFile` | `{sessionId, path, line?: number, limit?: number}` | `{text: string} \| {notOpen: true}` (the buffer, unsaved changes included) |
| `ide/writeFile` | `{sessionId, path, text: string}` | `{} \| {notOpen: true}` (through `WorkspaceEdit`, saved before it answers) |
| `ide/tool` | `{sessionId, tool: string, arguments: unknown}` | `{content: acp.ContentBlock[]; isError?: boolean}` (the MCP tool result) |

- `notOpen`: the document closed meanwhile; the host falls back to the next client or its own file system.
- A client that doesn't answer within 30 s counts as gone for that request; the host falls back as for `notOpen`
  (`ide/tool` then reports "no IDE attached").
- With no matching client, IDE-only tools answer "no IDE attached" (4.6).

### 8.13 Catalogs (reserved for the config spec)

- `Snapshot.harnesses`: `HarnessSummary = {harnessId, name, available: boolean, unavailableReason?: string,
  presets: {presetId, label, isDefault: boolean}[]}`: enough to start a session.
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
- **Negotiation:** the client sends the newest version it speaks. The host answers with
  `min(client, host)` when the majors match and that minor is one it supports; a host supports at least its own minor
  and the one before. Otherwise `hello` fails with `IncompatibleVersion`, data `{supported: {min: string, max:
  string}}`, and the extension's `auto` mode falls back to the embedded host with an update prompt (record 0002 §5).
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
  features: string[];                   // e.g. 'images' (can render image blocks)
  _meta?: Record<string, unknown>;
}
```

A method of a feature the host doesn't list fails with `-32601`. v1.0 features: `search`, `worktrees`, `files`,
`quota`, `temporaryRuns`, `import`.

## 10. Host state, crash, restart and update

### 10.1 `ServerState`

```ts
interface ServerState {
  update?: { version: string; state: 'available' | 'waitingForIdle' | 'askingUser' };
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
- **Returns queued prompts** to `queue.returned`, with `maybeSent` on the one being sent (§7.6). Nothing is sent
  until a user sends it.

### 10.3 Updates and restarts

- `host/restart` with no turn running restarts at once (`state: 'restarting'`; a `server.updated` with `stopping`
  goes out first).
- With turns running, it never stops them silently: it raises a host interaction of kind `restart` with
  `runningSessions`, offered to every `interactive` client with `admin`, and answers `state: 'waiting'` with its
  `interactionId`. The first answer wins: `now` cancels the running turns and restarts; `whenIdle` restarts when the
  last turn ends (`update.state = 'waitingForIdle'`); `cancel` drops the request.
- The desktop app (E5) is an ordinary client: it calls `host/restart` and answers the interaction like any other.

### 10.4 Embedded host

The embedded host speaks the same protocol. It has no crash recovery of its own beyond today's (sessions resume after
a reload), a new run on every window load, no `host/restart` (`-32601`), and no update state.

## 11. Errors

Errors use JSON-RPC's `error` object. Sunbeam errors use codes from the range JSON-RPC leaves to implementations
and carry a stable name in `data.name`:

| Code | `data.name` | When | Extra `data` |
| --- | --- | --- | --- |
| -32600 | — | invalid request, message too large | |
| -32601 | — | unknown method, or a feature the host doesn't offer | |
| -32602 | — | params fail the schema, wrong answer kind, unknown option | `issues?` |
| -32603 | — | internal error | |
| -32800 | — | request cancelled | |
| -32001 | `NotInitialized` | a request before `hello` | |
| -32002 | `IncompatibleVersion` | §9.1 | `supported: {min, max}` |
| -32003 | `ScopeRequired` | the client lacks the scope | `scope` |
| -32004 | `RoleRequired` | the client lacks the role | `role` |
| -32005 | `InvalidState` | the request doesn't fit the current state (a second `hello`) | `reason` |
| -32010 | `SessionNotFound` | | `sessionId` |
| -32011 | `SessionNotConnected` | the agent can't be reached or reconnected | `issue?` |
| -32012 | `NotSupported` | the agent lacks the capability (steering, delete, resume) | `capability` |
| -32020 | `InteractionNotFound` | | `interactionId` |
| -32021 | `InteractionNotPending` | §7.2 | `state`, `resolution` |
| -32030 | `PromptNotQueued` | §8.3 | `promptId` |
| -32040 | `AgentError` | the agent answered an ACP request with an error | `agentError: {code, message, data?}` |
| -32050 | `NotTrusted` | the folder isn't trusted (trust registry, 0.4; workspace trust in the embedded host) | `path` |
| -32051 | `OutsideRoots` | a path outside the session's roots | `path` |
| -32052 | `NotOwned` | a worktree or branch Sunbeam didn't create | `path` |
| -32060 | `HostStopping` | the host is stopping for an update or restart | |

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

- `hello` negotiation: matching, previous minor, incompatible major; roles withheld for missing scope.
- Snapshot, then events in `seq` order; resume within a run (events), across runs (snapshot), after the buffer was
  exceeded (snapshot); resubscribing.
- Two clients: first answer wins, the second gets `InteractionNotPending`; `interaction.resolved` names the answering
  client.
- An interaction raised with no client attached appears in the next client's first snapshot; it expires when the
  agent process stops; a late answer is refused.
- A repeated `promptId` is ignored; queued prompts are shared by two clients; `queue/claim` is won by one.
- Host restart with a turn running (server host): the session comes back idle and `interrupted`, its interaction
  expired, its queue returned.
- The in-memory transport with forced encode/decode passes the same suite.

## 14. Decided here

Small choices made in this spec (the issue's user decisions are in its header and on #397):

- ACP v2 shapes for every reused type, with v1 agents mapped up by the core (§2).
- `namespace/verb` request names, as ACP and LSP use; events have dotted types inside one `events` notification.
- One `seq` counter per run for all events, with transcript events delivered only to subscribers (§4.4).
- Snapshot inside the `hello` result; retention of at least 10,000 events and 10 minutes.
- The CLI's key uses the repository's main working tree (§3.1).
- Returned prompts are claimed by one client (`queue/claim`).
- IDE clients push their open documents (`ide/documentsChanged`), answering record 0002's follow-up for 4.6.
- Host restarts with running turns are confirmed through an interaction of kind `restart`, so the first-answer rule
  and the audit log cover them too.
- Scopes per method as record 0002 §8 implies, with `admin` for worktree removal, logs and restarts; the security
  spec (0.4) confirms or changes them.
