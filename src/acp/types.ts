/**
 * Version-neutral shapes exposed by `AcpConnection`. Protocol drivers translate v1/v2 wire shapes into these;
 * phase 2's adapters translate session updates into the internal model.
 */

export type ProtocolVersion = 1 | 2;

export interface AgentInfo {
  name: string;
  title?: string;
  version?: string;
}

/** Agent capabilities normalized across v1 and v2 (v2 makes list/resume/close baseline). */
export interface NormalizedAgentCapabilities {
  loadSession: boolean;
  listSessions: boolean;
  resumeSession: boolean;
  closeSession: boolean;
  deleteSession: boolean;
  additionalDirectories: boolean;
  promptImage: boolean;
  promptEmbeddedContext: boolean;
}

export interface AuthMethodInfo {
  id: string;
  name: string;
  description?: string;
  /** `agent` (protocol-driven login), `terminal` (interactive login in a terminal), or an unknown type. */
  type: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface InitializeOutcome {
  protocolVersion: ProtocolVersion;
  agentInfo?: AgentInfo;
  /** Raw, version-specific capabilities object as sent by the agent. */
  agentCapabilities: unknown;
  capabilities: NormalizedAgentCapabilities;
  authMethods: AuthMethodInfo[];
}

/** A `session/update` payload; `sessionUpdate` is the variant tag. Unknown variants are passed through. */
export interface RawSessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export interface SessionUpdateEvent {
  sessionId: string;
  protocolVersion: ProtocolVersion;
  update: RawSessionUpdate;
  /** False for variants the SDK/protocol version does not know. */
  known: boolean;
}

export interface SessionRoots {
  cwd: string;
  additionalDirectories: string[];
}

export interface NewSessionParams {
  cwd: string;
  additionalDirectories?: string[];
}

export interface SessionSetupResult {
  sessionId: string;
  /** Raw config options / modes as returned (version-specific shapes; adapters normalize in phase 2). */
  configOptions?: unknown[];
  modes?: unknown;
  raw: unknown;
}

export interface ListedSession {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
  additionalDirectories?: string[];
}

export interface ListSessionsResult {
  sessions: ListedSession[];
  nextCursor?: string;
}

export interface PromptResult {
  stopReason?: string;
  /** v2: ID of the inserted user message. */
  messageId?: string;
  /** v2: error reported on the idle state update (stop reason `error`). */
  error?: unknown;
}

export type PromptInput = string | Array<{ type: 'text'; text: string }>;

// ---- Agent → client interactions (routed to the InteractionBroker) ----

export interface PermissionOptionInfo {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRequest {
  sessionId: string;
  title: string;
  description?: string;
  toolCallId?: string;
  options: PermissionOptionInfo[];
  raw: unknown;
}

export type PermissionOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' };

export interface ElicitationRequest {
  sessionId?: string;
  message: string;
  mode: string;
  /** Form mode: JSON-schema-like description of the fields. */
  requestedSchema?: {
    title?: string | null;
    description?: string | null;
    properties?: Record<string, Record<string, unknown>>;
    required?: string[] | null;
  };
  /** URL mode. */
  url?: string;
  elicitationId?: string;
  raw: unknown;
}

export type ElicitationResult =
  { action: 'accept'; content?: Record<string, unknown> } | { action: 'decline' } | { action: 'cancel' };
