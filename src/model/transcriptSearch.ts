/**
 * Search across session titles and transcripts (#77). Pure logic over the `SessionStore`: live transcripts of
 * connected sessions and the cached ones of disconnected and archived sessions are both in memory. Matches
 * before a node's last `/clear` prompt are skipped: the chat cannot show them.
 */
import { isClearCommand } from './commands';
import { type SessionStore } from './SessionStore';
import { type SessionNode, type TranscriptItem } from './types';

export type SearchHitKind =
  'title' | 'user' | 'agent' | 'thought' | 'tool' | 'sessionMessage' | 'notice' | 'compaction';

export interface SearchHit {
  /** The session or subagent the match is in. */
  nodeId: string;
  kind: SearchHitKind;
  /** The matching transcript item; absent for a title match. */
  item?: TranscriptItem | undefined;
  /** One line of text around the first matching word. */
  snippet: string;
}

/** Shorter queries return nothing (every chat would match). */
export const MIN_QUERY_LENGTH = 2;
const DEFAULT_SEARCH_LIMIT = 200;
const SNIPPET_WIDTH = 120;
const SNIPPET_LEAD = 40;

/** The query's words, lower-cased; empty when the query is shorter than `MIN_QUERY_LENGTH`. */
export function queryWords(query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length < MIN_QUERY_LENGTH) return [];
  return trimmed.toLowerCase().split(/\s+/);
}

/** Every word occurs in `text` (case-insensitive). */
export function matchesAll(text: string, words: readonly string[]): boolean {
  if (!words.length) return false;
  const lower = text.toLowerCase();
  return words.every((w) => lower.includes(w));
}

/**
 * One line of `text` around the earliest matching word: whitespace collapsed, at most `SNIPPET_WIDTH`
 * characters, with `…` where it was cut.
 */
export function snippet(text: string, words: readonly string[]): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const lower = line.toLowerCase();
  const positions = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0);
  const first = positions.length ? Math.min(...positions) : 0;
  const start = first > SNIPPET_LEAD ? first - SNIPPET_LEAD : 0;
  const end = Math.min(line.length, start + SNIPPET_WIDTH);
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

/** Index of the last `/clear` prompt in the transcript, or 0: the chat starts there (#38). */
export function clearedFrom(transcript: readonly TranscriptItem[]): number {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const t = transcript[i];
    if (t?.kind === 'message' && t.role === 'user' && isClearCommand(t.text)) return i;
  }
  return 0;
}

/** The searchable text of a transcript item and its hit kind; undefined for items without text. */
function searchable(
  node: SessionNode,
  t: TranscriptItem,
): { kind: SearchHitKind; text: string } | undefined {
  switch (t.kind) {
    case 'message':
      return {
        kind: t.role === 'user' ? 'user' : t.role === 'agent' ? 'agent' : 'thought',
        text: t.text,
      };
    case 'toolCall': {
      const tc = node.toolCalls.get(t.toolCallId);
      if (!tc) return undefined;
      const title = tc.title ?? tc.name ?? '';
      const paths = tc.locations.map((l) => l.path).filter((p) => !title.includes(p));
      return { kind: 'tool', text: [title, ...paths].join(' ') };
    }
    case 'sessionMessage':
      return { kind: 'sessionMessage', text: t.text };
    case 'notice':
      return { kind: 'notice', text: [t.title, t.description ?? ''].join(' ') };
    case 'compaction':
      return t.summary ? { kind: 'compaction', text: t.summary } : undefined;
    case 'plan':
    case 'subagent':
    case 'interaction':
    case 'turnEnd':
    case 'divider':
    case 'unknown':
      return undefined;
  }
}

/** Matches in one node's visible transcript, newest first. */
export function searchNode(node: SessionNode, words: readonly string[]): SearchHit[] {
  const hits: SearchHit[] = [];
  if (!words.length) return hits;
  const from = clearedFrom(node.transcript);
  for (let i = node.transcript.length - 1; i >= from; i--) {
    const t = node.transcript[i];
    if (!t) continue;
    const s = searchable(node, t);
    if (s?.text && matchesAll(s.text, words))
      hits.push({ nodeId: node.id, kind: s.kind, item: t, snippet: snippet(s.text, words) });
  }
  return hits;
}

export interface SearchOptions {
  /** The title the panels show for a node (session title, or a subagent's). */
  titleOf: (nodeId: string) => string;
  limit?: number | undefined;
}

/**
 * Matches across every top-level session (connected, disconnected and archived) and its subagents. Sessions with
 * the latest activity come first; within a session, its title match, then its own transcript and then each
 * subagent's, newest first. At most `limit` hits.
 */
export function searchSessions(
  store: SessionStore,
  query: string,
  options: SearchOptions,
): SearchHit[] {
  const words = queryWords(query);
  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const hits: SearchHit[] = [];
  if (!words.length) return hits;
  const sessions = store
    .topLevel()
    .sort((a, b) => b.record.lastSeenAt.localeCompare(a.record.lastSeenAt));
  for (const session of sessions) {
    const title = options.titleOf(session.id);
    if (matchesAll(title, words)) hits.push({ nodeId: session.id, kind: 'title', snippet: title });
    for (const id of store.subtree(session.id)) {
      const node = store.get(id);
      if (node) hits.push(...searchNode(node, words));
      if (hits.length >= limit) return hits.slice(0, limit);
    }
  }
  return hits.slice(0, limit);
}
