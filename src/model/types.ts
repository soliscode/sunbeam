/** Internal data model (overview §5). Version-neutral: protocol adapters translate v1/v2 into these shapes. */

export type RunState = 'running' | 'idle' | 'requires_action' | 'unknown';

/** Persisted per top-level session (workspaceState). Subagents are never persisted. */
export interface SessionRecord {
  id: string;
  harnessId: string;
  cwd: string;
  additionalDirectories: string[];
  /** User rename. */
  titleOverride?: string;
  /** Last title reported by the agent (`session_info_update`), so disconnected sessions keep their title. */
  title?: string;
  baseRef?: string;
  startCommit?: string;
  createdWorktree?: string;
  pinned: boolean;
  archived: boolean;
  group?: string;
  createdAt: string;
  /** Last activity seen from the session (any update), ISO time. */
  lastSeenAt: string;
  /** When the user last viewed a finished turn (chat tab visible after the turn ended), ISO time (§6.4, #16). */
  lastViewedTurnAt?: string;
}

export type ConfigCategory = 'mode' | 'model' | 'model_config' | 'speed' | 'thought_level' | 'other';
export const KNOWN_CONFIG_CATEGORIES: readonly ConfigCategory[] = [
  'mode',
  'model',
  'model_config',
  'speed',
  'thought_level',
  'other',
];

export interface ConfigSelectChoice {
  value: string;
  name: string;
  description?: string;
  groupId?: string;
  groupName?: string;
}

export interface ConfigOption {
  /** v1 `id`, v2 `configId`. */
  id: string;
  name: string;
  description?: string;
  /** Normalized category; unknown or missing categories become `other` (#10). */
  category: ConfigCategory;
  /** The category as the agent sent it, when it was not one of the known values. */
  rawCategory?: string;
  /** `select`, `boolean`, or an unknown type (kept, shown read-only). */
  type: string;
  currentValue: unknown;
  /** Select choices, flattened (group info kept per choice). */
  choices: ConfigSelectChoice[];
  grouped: boolean;
}

export interface SessionMode {
  id: string;
  name: string;
  description?: string;
}

export interface ModesState {
  current: string;
  available: SessionMode[];
}

export interface Cost {
  amount: number;
  currency: string;
}

export interface Usage {
  used: number;
  size: number;
  /** Undefined = unknown (never display as 0). */
  cost?: Cost;
}

export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export type Plan =
  | { planId: string; type: 'items'; entries: PlanEntry[] }
  | { planId: string; type: 'markdown'; content: string; path?: string }
  | { planId: string; type: string; raw: unknown };

export const LEGACY_PLAN_ID = '__legacy';

export interface ToolCallLocation {
  path: string;
  line?: number;
}

export interface ToolCall {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  /** Raw content items (version-specific shapes: v1 diff has old/new text, v2 diff has changes + patch). */
  content: unknown[];
  locations: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** v2 `capabilities.cancel`. */
  canCancel?: boolean;
}

export type FileChangeKind = 'added' | 'modified' | 'deleted';

export interface ModifiedFile {
  path: string;
  firstToolCallId?: string;
  lastToolCallId?: string;
  editCount: number;
  kind?: FileChangeKind;
  /** Last per-edit texts (v1 diffs), for per-edit diffs in chat. */
  lastOldText?: string | null;
  lastNewText?: string;
  /** Last v2 git patch touching this file. */
  lastPatch?: string;
  /** Evidence kinds seen: `diff`, `location`, `fs_write`. */
  sources: string[];
}

export interface AvailableCommand {
  name: string;
  description?: string;
  inputHint?: string;
}

export interface PendingRequest {
  key: string;
  sessionId: string;
  kind: 'permission' | 'elicitation';
  title: string;
  createdAt: string;
}

export type MessageRole = 'user' | 'agent' | 'thought';

export type TranscriptItem =
  | { kind: 'message'; role: MessageRole; messageId?: string; text: string; attachments?: unknown[] }
  | { kind: 'toolCall'; toolCallId: string }
  | { kind: 'plan'; planId: string; removed?: boolean }
  | {
      kind: 'sessionMessage';
      messageId: string;
      senderSessionId?: string;
      recipientSessionId?: string;
      text: string;
    }
  | { kind: 'notice'; severity: string; title: string; description?: string }
  | { kind: 'compaction'; compactionId: string; status?: string; error?: string }
  | { kind: 'turnEnd'; stopReason?: string }
  | { kind: 'unknown'; variant: string; raw: unknown };

/** State reported by the agent (v2 `state_update`, or a subagent's `state`). */
export interface ReportedState {
  state: string;
  stopReason?: string;
  error?: unknown;
}

/** Live data every session — top-level or subagent — has (child updates arrive under the child's own id). */
export interface SessionData {
  id: string;
  title?: string;
  /** Derived by `StateDeriver`; undefined for a subagent with no reported state ("—"). */
  state?: RunState;
  /** Last turn stop reason (v1 prompt response, v2 idle state, subagent idle state). */
  stopReason?: string;
  error?: unknown;
  /** ISO time the last turn ended (for the "unseen result" icon). */
  lastTurnEndedAt?: string;
  configOptions: ConfigOption[];
  modes?: ModesState;
  usage?: Usage;
  plans: Map<string, Plan>;
  toolCalls: Map<string, ToolCall>;
  modifiedFiles: Map<string, ModifiedFile>;
  commands: AvailableCommand[];
  pendingRequests: PendingRequest[];
  transcript: TranscriptItem[];
  /** IDs of direct children (subagents). */
  children: string[];
  reportedState?: ReportedState;
}

export interface SessionLive extends SessionData {
  kind: 'session';
  record: SessionRecord;
  protocolVersion?: 1 | 2;
  agentInfo?: { name: string; title?: string; version?: string };
  connected: boolean;
  promptInFlight: boolean;
  branch?: string;
}

export interface SubagentNode extends SessionData {
  kind: 'subagent';
  parentId: string;
  description?: string;
  /** Reported values; undefined = never reported or cleared (inherit from parent). */
  cwd?: string;
  additionalDirectories?: string[];
  canCancel: boolean;
  isWorktree: boolean;
}

export type SessionNode = SessionLive | SubagentNode;

export function emptySessionData(id: string): SessionData {
  return {
    id,
    configOptions: [],
    plans: new Map(),
    toolCalls: new Map(),
    modifiedFiles: new Map(),
    commands: [],
    pendingRequests: [],
    transcript: [],
    children: [],
  };
}
