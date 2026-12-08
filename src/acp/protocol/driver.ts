import { type Logger } from '../../util/logger';
import { type ClientServices } from '../ClientHandlers';
import { type TapObserver } from '../streamTap';
import {
  type AgentInfo,
  type InitializeOutcome,
  type ListSessionsResult,
  type NewSessionParams,
  type PromptBlock,
  type PromptInput,
  type PromptResult,
  type ProtocolVersion,
  type SessionRoots,
  type SessionSetupResult,
  type SessionUpdateEvent,
} from '../types';

export interface ByteStreams {
  /** Agent stdin. */
  output: WritableStream<Uint8Array>;
  /** Agent stdout. */
  input: ReadableStream<Uint8Array>;
}

export interface DriverOptions {
  bytes: ByteStreams;
  services: ClientServices;
  clientInfo: { name: string; title: string; version: string };
  onUpdate(event: SessionUpdateEvent): void;
  /** Observes raw JSON-RPC messages for the traffic log. */
  observer: TapObserver<unknown>;
  logger: Logger;
}

/**
 * One protocol version's view of an ACP connection, built on the official SDK's client app for that version.
 * All wire-shape differences between v1 and v2 live behind this interface.
 */
export interface ProtocolDriver {
  readonly version: ProtocolVersion;
  readonly closed: Promise<void>;
  initialize(): Promise<InitializeOutcome>;
  authenticate(methodId: string): Promise<void>;
  newSession(params: NewSessionParams): Promise<SessionSetupResult>;
  /** `meta`: agent-specific `_meta`, sent again on every setup request (#28). */
  loadSession(
    sessionId: string,
    roots: SessionRoots,
    meta?: Record<string, unknown>,
  ): Promise<SessionSetupResult>;
  resumeSession(
    sessionId: string,
    roots: SessionRoots,
    replay: boolean,
    meta?: Record<string, unknown>,
  ): Promise<SessionSetupResult>;
  listSessions(cwd?: string, cursor?: string): Promise<ListSessionsResult>;
  closeSession(sessionId: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  prompt(sessionId: string, prompt: PromptInput): Promise<PromptResult>;
  cancel(sessionId: string): Promise<void>;
  setMode(sessionId: string, modeId: string): Promise<void>;
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<unknown[] | undefined>;
  close(): void;
}

/** Thrown by the v2 driver when the agent selected protocol v1; the connection must be re-established with v1. */
export class ProtocolDowngradeError extends Error {
  constructor(readonly selectedVersion: number) {
    super(`Agent selected ACP protocol v${selectedVersion}`);
    this.name = 'ProtocolDowngradeError';
  }
}

export class UnsupportedOperationError extends Error {
  constructor(operation: string, reason: string) {
    super(`${operation} is not supported: ${reason}`);
    this.name = 'UnsupportedOperationError';
  }
}

export function toContentBlocks(prompt: PromptInput): PromptBlock[] {
  return typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt;
}

/** `_meta` for a setup request, when there is any. */
export function metaField(meta: Record<string, unknown> | undefined): {
  _meta?: Record<string, unknown>;
} {
  return meta && Object.keys(meta).length ? { _meta: meta } : {};
}

/** ACP support markers: present (non-null, non-false) means supported. */
export function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

/** Maps an ACP `Implementation` (v1 `agentInfo`, v2 `info`) to our `AgentInfo`. */
export function toAgentInfo(
  impl: { name: string; title?: string | null; version?: string | null } | null | undefined,
): AgentInfo | undefined {
  if (!impl) return undefined;
  return { name: impl.name, title: impl.title ?? undefined, version: impl.version ?? undefined };
}
