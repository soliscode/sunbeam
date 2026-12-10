import assert from 'node:assert/strict';
import { chatItemIdOf, chatItems } from '../../src/chat/chatPresentation';
import { type InternalEvent } from '../../src/model/events';
import { RecordPersistence, RECORDS_KEY } from '../../src/model/persistence';
import { SessionStore } from '../../src/model/SessionStore';
import {
  clearedFrom,
  matchesAll,
  queryWords,
  searchNode,
  searchSessions,
  snippet,
} from '../../src/model/transcriptSearch';
import { type SessionRecord, type TranscriptItem } from '../../src/model/types';
import { recentCwds } from '../../src/views/newSessionPresentation';
import { nodePath, searchEmptyItem, searchPickItems } from '../../src/views/sessionSearch';
import { MemoryLogger } from '../support/fakes';

const logger = new MemoryLogger();

function record(id: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    harnessId: 'codex',
    cwd: `/work/${id}`,
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

const msg = (role: 'user' | 'agent' | 'thought', text: string, messageId?: string) =>
  ({
    type: 'MessageUpsert',
    role,
    messageId: messageId ?? `${role}-${text}`,
    text,
  }) as InternalEvent;

const titleOf = (store: SessionStore) => (id: string) => {
  const n = store.get(id);
  if (!n) return id;
  return n.kind === 'session' ? (n.record.titleOverride ?? id) : (n.title ?? id);
};

function newStore(): SessionStore {
  return new SessionStore({ logger, debounceMs: 1 });
}

suite('Session search (#77): matching', () => {
  test('query words: trimmed, lower-cased, at least two characters', () => {
    assert.deepEqual(queryWords('  Auth   Login '), ['auth', 'login']);
    assert.deepEqual(queryWords('a'), []);
    assert.deepEqual(queryWords('  '), []);
    assert.deepEqual(queryWords('ab'), ['ab']);
  });

  test('every word must occur, in any order, case-insensitive', () => {
    assert.equal(matchesAll('Fixed the LOGIN flow in auth.ts', ['auth', 'login']), true);
    assert.equal(matchesAll('Fixed the login flow', ['auth', 'login']), false);
    assert.equal(matchesAll('anything', []), false);
  });

  test('snippet: one line around the first match, cut with ellipses', () => {
    assert.equal(snippet('short\ntext  here', ['text']), 'short text here');
    const long = `${'x'.repeat(100)} needle ${'y'.repeat(200)}`;
    const s = snippet(long, ['needle']);
    assert.ok(s.startsWith('…') && s.endsWith('…'), s);
    assert.ok(s.includes('needle'));
    assert.ok(s.length <= 122, `length ${s.length}`);
    assert.ok(!snippet(`needle ${'y'.repeat(200)}`, ['needle']).startsWith('…'));
  });

  test('clearedFrom: index of the last /clear prompt, else 0', () => {
    const items: TranscriptItem[] = [
      { kind: 'message', role: 'user', text: 'a' },
      { kind: 'message', role: 'user', text: '/clear' },
      { kind: 'message', role: 'agent', text: '/clear' },
      { kind: 'message', role: 'user', text: 'b' },
    ];
    assert.equal(clearedFrom(items), 1);
    assert.equal(clearedFrom(items.slice(2)), 0);
  });
});

suite('Session search (#77): sessions', () => {
  test('finds every kind of text, newest first; skips what is before /clear', () => {
    const store = newStore();
    store.addSession(record('s1'), { connected: true, protocolVersion: 1 });
    store.apply('s1', [
      msg('user', 'auth before clear'),
      msg('user', '/clear'),
      msg('user', 'Please fix the auth bug'),
      msg('thought', 'The auth code lives in login.ts'),
      {
        type: 'ToolCallUpsert',
        toolCallId: 't1',
        patch: { title: 'Edit file', locations: [{ path: '/work/s1/src/auth/login.ts' }] },
        replace: true,
      },
      msg('agent', 'I changed the AUTH check.'),
      { type: 'Notice', severity: 'info', title: 'Auth refreshed', description: 'token' },
      { type: 'SessionMessage', messageId: 'm1', text: 'sub says auth' } as InternalEvent,
      { type: 'Compaction', compactionId: 'c1', status: 'completed' },
      { type: 'CompactionSummaryChunk', compactionId: 'c1', text: 'summary about auth' },
    ]);
    const hits = searchNode(store.get('s1')!, queryWords('auth'));
    assert.deepEqual(
      hits.map((h) => h.kind),
      ['compaction', 'sessionMessage', 'notice', 'agent', 'tool', 'thought', 'user'],
    );
    assert.ok(hits.every((h) => !h.snippet.includes('before clear')));
    assert.equal(
      hits.find((h) => h.kind === 'tool')?.snippet,
      'Edit file /work/s1/src/auth/login.ts',
    );
  });

  test('titles, archived and cached sessions, subagents; latest activity first; limit', () => {
    const store = newStore();
    store.addSession(record('old', { titleOverride: 'Auth refactor', archived: true }), {
      connected: false,
    });
    store.hydrate('old', {
      items: [{ kind: 'message', role: 'agent', text: 'cached auth reply' }],
      toolCalls: [],
      plans: [],
      interactions: [],
    });
    store.addSession(record('new', { lastSeenAt: '2026-06-01T00:00:00.000Z' }), {
      connected: true,
      protocolVersion: 1,
    });
    store.apply('new', [
      msg('user', 'auth please'),
      { type: 'SubagentUpsert', childId: 'child', patch: { title: 'Explorer' } },
    ]);
    store.apply('child', [msg('agent', 'found the auth module')]);

    const hits = searchSessions(store, 'auth', { titleOf: titleOf(store) });
    assert.deepEqual(
      hits.map((h) => `${h.nodeId}:${h.kind}`),
      ['new:user', 'child:agent', 'old:title', 'old:agent'],
    );
    assert.equal(hits[2]?.item, undefined);
    assert.equal(searchSessions(store, 'auth', { titleOf: titleOf(store), limit: 2 }).length, 2);
    assert.deepEqual(searchSessions(store, 'a', { titleOf: titleOf(store) }), []);
    assert.deepEqual(searchSessions(store, 'nothing here', { titleOf: titleOf(store) }), []);

    const items = searchPickItems(
      { store, titleOf: titleOf(store), harnessName: () => 'Codex' },
      hits,
    );
    assert.deepEqual(items[1], {
      label: '$(hubot) found the auth module',
      description: 'new › Explorer · reply',
      detail: 'Codex',
      value: '1',
    });
    assert.equal(items[2]!.description, 'Auth refactor · title');
    assert.equal(items[2]!.detail, 'Codex · archived');
    assert.equal(nodePath(store, 'child', titleOf(store)), 'new › Explorer');
  });

  test('empty QuickPick row: too short or no match', () => {
    assert.match(searchEmptyItem('a', 2).label, /at least 2 characters/);
    assert.equal(searchEmptyItem(' xyz ', 2).label, 'No session or chat matches "xyz"');
  });
});

suite('Session search (#77): chat item of a hit', () => {
  const ctx = (store: SessionStore) => ({ store, harnessDisplayName: () => 'Codex' });

  test('the same object, or the equal entry after a replay', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [msg('user', 'hello auth', 'u1'), msg('agent', 'reply', 'a1')]);
    const node = store.get('s')!;
    const hit = searchNode(node, ['auth'])[0]!;
    const id = chatItemIdOf(node, hit.item!);
    assert.ok(id);
    assert.equal(chatItems(ctx(store), node).find((i) => i.id === id)?.kind, 'user');

    // A replay rebuilds the transcript with new objects: found by messageId (or role and text).
    node.transcript = node.transcript.map((t) => ({ ...t }));
    const again = chatItemIdOf(node, hit.item!);
    assert.ok(again);
    assert.notEqual(again, id);
    const item = chatItems(ctx(store), node).find((i) => i.id === again);
    assert.equal(item?.kind === 'user' ? item.text : undefined, 'hello auth');

    // Not shown (yet): undefined.
    node.transcript = [];
    assert.equal(chatItemIdOf(node, hit.item!), undefined);
  });

  test('a tool call is found by its toolCallId', () => {
    const store = newStore();
    store.addSession(record('s'), { connected: true, protocolVersion: 1 });
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 't1',
        patch: { title: 'Read auth.ts', locations: [] },
        replace: true,
      },
    ]);
    const node = store.get('s')!;
    const target = searchNode(node, ['auth'])[0]!.item!;
    node.transcript = node.transcript.map((t) => ({ ...t }));
    const id = chatItemIdOf(node, target);
    assert.equal(chatItems(ctx(store), node).find((i) => i.id === id)?.kind, 'tool');
  });
});

suite('Session search (#77): stored records without lastSeenAt', () => {
  test('load with createdAt (or empty) as their time; search and recent folders sort them', () => {
    const { lastSeenAt: _a, ...noTime } = record('old', { titleOverride: 'auth old' });
    const {
      lastSeenAt: _b,
      createdAt: _c,
      ...noTimes
    } = record('bare', { titleOverride: 'auth bare' });
    const persistence = new RecordPersistence({
      get: (k) =>
        k === RECORDS_KEY
          ? [
              noTime,
              noTimes,
              record('new', { titleOverride: 'auth new', lastSeenAt: '2026-06-01T00:00:00.000Z' }),
            ]
          : undefined,
      update: () => Promise.resolve(),
    });
    const records = persistence.load();
    assert.equal(records.find((r) => r.id === 'old')?.lastSeenAt, '2026-01-01T00:00:00.000Z');
    assert.equal(records.find((r) => r.id === 'bare')?.lastSeenAt, '');

    const store = newStore();
    for (const r of records) store.addSession(r, { connected: false });
    assert.deepEqual(
      searchSessions(store, 'auth', { titleOf: titleOf(store) }).map((h) => h.nodeId),
      ['new', 'old', 'bare'],
    );
    assert.deepEqual(recentCwds(records), ['/work/new', '/work/old', '/work/bare']);
  });
});
