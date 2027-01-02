/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type AuthMethodStore } from '../acp/authMemory';
import { isRecord } from './adapters/common';
import { withoutImageData } from './images';
import { type SavedPrompt } from './queuePersistence';
import {
  type CachedHistory,
  elicitationAnswers,
  type Interaction,
  type Plan,
  type SessionData,
  type SessionRecord,
  type TerminalExitStatus,
  type TerminalState,
  type ToolCall,
  type TranscriptItem,
} from './types';

/** A small key/value store (`vscode.Memento`-compatible): the harness probe cache and the extension's UI state. */
export interface KeyValueStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void> | Promise<void>;
}

/**
 * Session records (one per top-level session; subagents are never saved). Reads answer from memory, with the changes
 * made so far; a host may delay its writes until `flush`.
 */
export interface RecordStore {
  load(): SessionRecord[];
  get(id: string): SessionRecord | undefined;
  /** Whether session `id`'s record is stored, not only waiting for a delayed write (#375). */
  isStored(id: string): boolean;
  upsert(record: SessionRecord): void;
  remove(id: string): void;
  /** Settles once the changes made so far are stored; rejects when they could not be. */
  flush(): Promise<void>;
}

/** The end of each session's transcript, shown when the agent cannot replay history. Failed writes are only logged. */
export interface TranscriptStore {
  /** Saves what `snapshot()` returns some time soon; it is read when the write runs. */
  schedule(sessionId: string, snapshot: () => CachedHistory): void;
  /** Saves it now and drops a scheduled write, so a crash right after keeps it (#317). */
  writeNow(sessionId: string, snapshot: () => CachedHistory): Promise<void>;
  /** Drops a scheduled write (e.g. a replay that failed half-way must not overwrite the cache). */
  cancel(sessionId: string): void;
  load(sessionId: string): Promise<SavedHistory | undefined>;
  /** Forgets the session's transcript, also when a write is running. */
  remove(sessionId: string): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Queued prompts per top-level session (#316), saved at once on every change.
 *
 * Changes made together (in the same synchronous run) must be stored together, all or none, also across sessions
 * (#369): when a queue moves to another session, the old entry is removed before the new one is saved, and a crash
 * between two separate writes would lose the prompts.
 */
export interface QueueStore {
  /** The prompts a closed window left for session `id`. */
  get(id: string): SavedPrompt[];
  /** Replaces what is saved for session `id` (none: its entry goes). Later changes to `prompts` have no effect. */
  save(id: string, prompts: SavedPrompt[]): void;
  remove(id: string): void;
  /** Drops the entries of sessions `keep` refuses. */
  prune(keep: (id: string) => boolean): void;
  /** Settles once the changes made so far are stored: true, or false when that failed (logged, never thrown). */
  flush(): Promise<boolean>;
  /**
   * The next writes wait for `store`, which stores a session's record (#369): prompts are never stored without it.
   * While it fails, the writes are held and try it again (#375). `key`: asking again while it is waited for adds
   * nothing.
   */
  after(store: () => Promise<unknown>, key?: string): void;
}

/**
 * Everything the core saves about sessions (decision record 0002 §3). Each host has a permanent implementation: the
 * extension's is `apps/vscode/src/persistence`. Stored data is untrusted (older versions, manual edits): hosts read it
 * through the core's parsers (`parseSessionRecords`, `parseSavedHistory`, `parseSavedQueues`, `parseAuthMethods`).
 */
export interface SessionPersistence {
  readonly records: RecordStore;
  readonly transcripts: TranscriptStore;
  readonly queues: QueueStore;
  /** Remembered sign-in methods: method IDs only, never credentials. */
  readonly authMethods: AuthMethodStore;
}

/** Stored session records: the entries that have an id. */
export function parseSessionRecords(raw: unknown): SessionRecord[] {
  return (Array.isArray(raw) ? (raw as unknown[]) : []).flatMap((r) => {
    if (!isRecord(r) || typeof r['id'] !== 'string') return [];
    const record = { ...r } as unknown as SessionRecord;
    // Sorted by recency (Search Sessions, recent folders): a missing time sorts last instead of throwing.
    if (typeof r['lastSeenAt'] !== 'string')
      record.lastSeenAt = typeof r['createdAt'] === 'string' ? r['createdAt'] : '';
    return [record];
  });
}

export const DEFAULT_TRANSCRIPT_CACHE_ITEMS = 500;

/** A cached history and when it was saved. */
export type SavedHistory = CachedHistory & { savedAt: string };

/**
 * The part of a node's history the cache keeps: the last `limit` transcript items and the tool calls, plans and
 * request cards they refer to, and the headers of the terminals those tool calls show. Divider lines are not cached,
 * and raw tool output and terminal output are dropped (they can be huge).
 */
export function cacheSnapshot(node: SessionData, limit: number): CachedHistory {
  const items = node.transcript
    .filter((t) => t.kind !== 'divider')
    .slice(-limit)
    .map((t) =>
      t.kind === 'message' && t.attachments
        ? { ...t, attachments: withoutImageData(t.attachments) }
        : // Sent files and browser screenshots (inline image blocks) lose their data too (#265 review).
          t.kind === 'files'
          ? { ...t, files: withoutImageData(t.files) }
          : t,
    );
  const toolCalls: ToolCall[] = [];
  const plans: Plan[] = [];
  const interactions: Interaction[] = [];
  const terminals = new Map<string, TerminalState>();
  const seenPlans = new Set<string>();
  for (const t of items) {
    if (t.kind === 'toolCall') {
      const tc = node.toolCalls.get(t.toolCallId);
      if (tc) {
        const { rawOutput: _drop, ...rest } = tc;
        toolCalls.push({ ...rest, content: withoutImageData(rest.content) });
        for (const c of tc.content) {
          const id = isRecord(c) && c['type'] === 'terminal' ? c['terminalId'] : undefined;
          const t = typeof id === 'string' ? node.terminals.get(id) : undefined;
          if (t && !terminals.has(t.terminalId))
            terminals.set(t.terminalId, {
              terminalId: t.terminalId,
              output: '',
              command: t.command,
              cwd: t.cwd,
              exitStatus: t.exitStatus,
              // Already moved aside: hydrating does not move it again (#352).
              ...(t.earlier ? { earlier: true } : {}),
              ...(t.label !== undefined ? { label: t.label } : {}),
            });
        }
      }
    } else if (t.kind === 'plan' && !seenPlans.has(t.planId)) {
      seenPlans.add(t.planId);
      const plan = node.plans.get(t.planId);
      if (plan) plans.push(plan);
    } else if (t.kind === 'interaction') {
      const i = node.interactions.get(t.key);
      if (i) interactions.push(i);
    }
  }
  return { items, toolCalls, plans, interactions, terminals: [...terminals.values()] };
}

const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** A cached terminal header (#115 review), or undefined when malformed. */
function cachedTerminal(v: unknown): TerminalState | undefined {
  if (!isRecord(v) || typeof v['terminalId'] !== 'string') return undefined;
  const exit = v['exitStatus'];
  const exitStatus: TerminalExitStatus | undefined = isRecord(exit)
    ? {
        exitCode: typeof exit['exitCode'] === 'number' ? exit['exitCode'] : null,
        signal: optStr(exit['signal']) ?? null,
      }
    : undefined;
  return {
    terminalId: v['terminalId'],
    output: '',
    command: optStr(v['command']),
    cwd: optStr(v['cwd']),
    exitStatus,
    ...(v['earlier'] === true ? { earlier: true } : {}),
    ...(typeof v['label'] === 'string' ? { label: v['label'] } : {}),
  };
}

const arrayOr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/**
 * A stored history (`SavedHistory` with a `version`), or undefined when it is not one. Version 1 (items only) is still
 * read.
 */
export function parseSavedHistory(data: unknown): SavedHistory | undefined {
  if (!isRecord(data) || (data['version'] !== 1 && data['version'] !== 2)) return undefined;
  if (typeof data['savedAt'] !== 'string' || !Array.isArray(data['items'])) return undefined;
  return {
    savedAt: data['savedAt'],
    items: arrayOr<TranscriptItem>(data['items']).filter(
      (t) => typeof (t as { kind?: unknown } | null)?.kind === 'string',
    ),
    toolCalls: arrayOr<ToolCall>(data['toolCalls']).filter(
      (t) => typeof (t as { toolCallId?: unknown } | null)?.toolCallId === 'string',
    ),
    plans: arrayOr<Plan>(data['plans']).filter(
      (p) => typeof (p as { planId?: unknown } | null)?.planId === 'string',
    ),
    interactions: arrayOr<Interaction>(data['interactions'])
      .filter((i) => typeof (i as { key?: unknown } | null)?.key === 'string')
      .map(({ answers, ...i }) => {
        const valid = answers === undefined ? undefined : elicitationAnswers(answers);
        return valid ? { ...i, answers: valid } : i;
      }),
    terminals: arrayOr<unknown>(data['terminals'])
      .map(cachedTerminal)
      .filter((t) => t !== undefined),
  };
}
