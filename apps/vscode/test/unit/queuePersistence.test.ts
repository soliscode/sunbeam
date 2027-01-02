/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  imagesNotSavedNotice,
  MAYBE_SENT_NOTICE,
  parseSavedQueues,
  restoreNotices,
  savedPrompts,
  showsTurn,
} from '@soliscode/sunbeam-core/model/queuePersistence';
import { QUEUED_PROMPTS_KEY, QueuePersistence } from '../../src/persistence/QueuePersistence';
import type { Logger } from '@soliscode/sunbeam-core/util/logger';
import { emptySessionData, type SessionLive } from '@soliscode/sunbeam-core/model/types';

function session(extra: Partial<SessionLive> = {}): SessionLive {
  return {
    ...emptySessionData('s'),
    kind: 'session',
    record: {
      id: 's',
      harnessId: 'h',
      cwd: '/w',
      additionalDirectories: [],
      archived: false,
      createdAt: '2026-12-29T00:00:00Z',
      lastSeenAt: '2026-12-29T00:00:00Z',
    },
    connected: true,
    promptInFlight: false,
    queuedPrompts: [],
    ...extra,
  };
}

/** Saves what `node` would give back, as `SessionService` does. */
function save(queues: QueuePersistence, node: SessionLive): void {
  queues.save(node.record.id, savedPrompts(node));
}

const image = (name: string) => ({
  uri: '',
  name,
  image: { data: 'aGk=', mimeType: 'image/png' },
});

suite('Queued prompts saved across reloads (#316)', () => {
  test('saved oldest first: handed and restored drafts, prompt being sent, queue; no image data, title or turn', () => {
    const turn = { start: () => undefined, end: () => undefined };
    const node = session({
      handedDraft: { id: 'h', text: 'handed', attachments: [] },
      restoredDraft: { id: 'r', text: 'draft', attachments: [], droppedImages: ['old.png'] },
      sendingPrompt: { id: 'q1', text: 'sending', attachments: [image('a.png')] },
      queuedPrompts: [
        {
          id: 'q2',
          text: 'queued',
          title: 'Generated',
          turn,
          attachments: [
            { uri: 'file:///w/a.ts', name: 'a.ts:1-2', text: 'code' },
            image('b.png'),
            image('c.png'),
          ],
        },
      ],
    });
    assert.deepEqual(savedPrompts(node), [
      { text: 'handed', attachments: [] },
      { text: 'draft', attachments: [], droppedImages: ['old.png'] },
      { text: 'sending', attachments: [], droppedImages: ['a.png'], maybeSent: true },
      {
        text: 'queued',
        attachments: [{ uri: 'file:///w/a.ts', name: 'a.ts:1-2', text: 'code' }],
        droppedImages: ['b.png', 'c.png'],
      },
    ]);
  });

  test('notices name the left-out images (and count the rest) and say when a prompt may have been sent', () => {
    assert.equal(
      imagesNotSavedNotice(['a.png']),
      'a.png was not kept when the window closed: attach it again.',
    );
    assert.equal(
      imagesNotSavedNotice(['a.png', 'b.png']),
      'a.png and b.png were not kept when the window closed: attach them again.',
    );
    assert.equal(
      imagesNotSavedNotice(['a.png', 'b.png', 'c.png', 'd.png', 'e.png']),
      'a.png, b.png, c.png and 2 more were not kept when the window closed: attach them again.',
    );
    assert.deepEqual(
      restoreNotices({ text: 'x', attachments: [], droppedImages: ['a.png'], maybeSent: true }),
      [MAYBE_SENT_NOTICE, imagesNotSavedNotice(['a.png'])],
    );
    assert.deepEqual(restoreNotices({ text: 'x', attachments: [] }), []);
  });

  test('a failed write is logged without the prompts and does not break later writes', async () => {
    const warnings: string[] = [];
    let fail = true;
    const kv = new Map<string, unknown>();
    const queues = new QueuePersistence(
      {
        get: (k) => kv.get(k),
        update: (k, v) => {
          if (fail) return Promise.reject(new Error('disk full'));
          kv.set(k, v);
          return Promise.resolve();
        },
      },
      {
        info: () => undefined,
        debug: () => undefined,
        error: () => undefined,
        warn: (m) => warnings.push(m),
      },
    );
    save(queues, session({ queuedPrompts: [{ id: 'q', text: 'secret', attachments: [] }] }));
    assert.equal(await queues.flush(), false, '#369: flush says the write failed');
    assert.deepEqual(warnings, ['Could not save queued prompts: disk full']);
    fail = false;
    save(queues, session({ queuedPrompts: [{ id: 'q', text: 'later', attachments: [] }] }));
    assert.equal(await queues.flush(), true);
    assert.deepEqual(kv.get(QUEUED_PROMPTS_KEY), { s: [{ text: 'later', attachments: [] }] });
  });

  test('stored data is untrusted: malformed entries and fields are dropped', () => {
    const parsed = parseSavedQueues({
      good: [
        {
          text: 'keep',
          attachments: [{ uri: 'file:///x', name: 'x' }, { uri: 1 }, 'junk'],
          droppedImages: ['n.png', 2],
          maybeSent: 'yes',
        },
        { text: '', attachments: [], droppedImages: ['only.png'], maybeSent: true },
        { text: 5 },
        { text: '   ', attachments: [] },
        null,
      ],
      notArray: { text: 'x' },
      empty: [],
    });
    assert.deepEqual([...parsed.keys()], ['good']);
    assert.deepEqual(parsed.get('good'), [
      { text: 'keep', attachments: [{ uri: 'file:///x', name: 'x' }], droppedImages: ['n.png'] },
      { text: '', attachments: [], droppedImages: ['only.png'], maybeSent: true },
    ]);
    assert.equal(parseSavedQueues(undefined).size, 0);
    assert.equal(parseSavedQueues([1, 2]).size, 0);
  });

  test('writes at once, removes empty entries and prunes sessions without a record', async () => {
    const kv = new Map<string, unknown>([
      [QUEUED_PROMPTS_KEY, { old: [{ text: 'orphan', attachments: [] }] }],
    ]);
    const writes: unknown[] = [];
    const queues = new QueuePersistence({
      get: (k) => kv.get(k),
      update: (k, v) => {
        kv.set(k, v);
        writes.push(v);
        return Promise.resolve();
      },
    });
    save(queues, session());
    assert.equal(writes.length, 0, 'nothing saved, nothing to remove');
    save(queues, session({ queuedPrompts: [{ id: 'q', text: 'one', attachments: [] }] }));
    await queues.flush();
    assert.deepEqual(kv.get(QUEUED_PROMPTS_KEY), {
      old: [{ text: 'orphan', attachments: [] }],
      s: [{ text: 'one', attachments: [] }],
    });
    queues.prune((id) => id === 's');
    save(queues, session());
    await queues.flush();
    assert.deepEqual(kv.get(QUEUED_PROMPTS_KEY), {});
    queues.remove('s');
    await queues.flush();
    // #369: the prune and the save were made together: one write.
    assert.equal(
      writes.length,
      2,
      'changes made together are one write; removing nothing writes nothing',
    );
  });

  test('#369: a prompt being sent is saved until the agent has it', () => {
    const sending = { id: 'q', text: 'going', attachments: [] };
    assert.deepEqual(savedPrompts(session({ sendingPrompt: sending })), [
      { text: 'going', attachments: [], maybeSent: true },
    ]);
    assert.equal(
      savedPrompts(session({ sendingPrompt: sending, sendingStage: 'requested' })).length,
      1,
      'its request is out, but the agent may not have it',
    );
    assert.deepEqual(
      savedPrompts(session({ sendingPrompt: sending, sendingStage: 'received' })),
      [],
      'the agent answered: a reload must not give it back',
    );
  });

  test('#369: a queue moving between sessions is one write, after the new record is stored', async () => {
    const writes: Record<string, unknown>[] = [];
    const queues = new QueuePersistence({
      get: () => undefined,
      update: (_k, v) => {
        writes.push(v as Record<string, unknown>);
        return Promise.resolve();
      },
    });
    const prompt = { id: 'q', text: 'moving', attachments: [] };
    const node = (id: string, queuedPrompts: (typeof prompt)[]) =>
      session({ record: { ...session().record, id }, queuedPrompts });
    save(queues, node('old', [prompt]));
    await queues.flush();
    let storeRecord: (value?: unknown) => void = () => undefined;
    const recordStored = new Promise((res) => {
      storeRecord = res;
    });
    queues.after(() => recordStored);
    save(queues, node('old', []));
    save(queues, node('new', [prompt]));
    await new Promise((res) => setTimeout(res, 10));
    assert.equal(writes.length, 1, 'held until the record is stored');
    storeRecord();
    await queues.flush();
    assert.deepEqual(writes, [
      { old: [{ text: 'moving', attachments: [] }] },
      { new: [{ text: 'moving', attachments: [] }] },
    ]);
  });

  test('#375: a record asked for while a write waits holds that write too', async () => {
    const writes: Record<string, unknown>[] = [];
    const queues = new QueuePersistence({
      get: () => undefined,
      update: (_k, v) => {
        writes.push(v as Record<string, unknown>);
        return Promise.resolve();
      },
    });
    const prompt = { id: 'q', text: 'moving', attachments: [] };
    const node = (id: string, queuedPrompts: (typeof prompt)[]) =>
      session({ record: { ...session().record, id }, queuedPrompts });
    let storeFirst: () => void = () => undefined;
    let storeSecond: () => void = () => undefined;
    queues.after(() => new Promise<void>((res) => (storeFirst = res)));
    save(queues, node('one', [prompt]));
    await new Promise((res) => setTimeout(res, 5));
    // A second replacement while the write waits for the first record.
    queues.after(() => new Promise<void>((res) => (storeSecond = res)));
    save(queues, node('two', [prompt]));
    storeFirst();
    await new Promise((res) => setTimeout(res, 10));
    assert.equal(writes.length, 0, 'the second record is not stored yet: nothing written');
    storeSecond();
    await queues.flush();
    assert.equal(writes.length, 1);
    assert.deepEqual(Object.keys(writes[0] ?? {}).sort(), ['one', 'two']);
  });

  test('#375: a record that could not be stored holds the writes until a later write stores it', async () => {
    const kv = new Map<string, unknown>();
    const warnings: string[] = [];
    const queues = new QueuePersistence(
      {
        get: (k) => kv.get(k),
        update: (k, v) => {
          kv.set(k, v);
          return Promise.resolve();
        },
      },
      { warn: (m: string) => warnings.push(m) } as unknown as Logger,
    );
    const prompt = { id: 'q', text: 'moving', attachments: [] };
    const node = (id: string, queuedPrompts: (typeof prompt)[]) =>
      session({ record: { ...session().record, id }, queuedPrompts });
    save(queues, node('old', [prompt]));
    await queues.flush();
    let attempts = 0;
    queues.after(() => {
      attempts++;
      return attempts === 1 ? Promise.reject(new Error('disk full')) : Promise.resolve();
    });
    save(queues, node('old', []));
    save(queues, node('new', [prompt]));
    assert.equal(await queues.flush(), false, 'not written');
    assert.deepEqual(
      kv.get(QUEUED_PROMPTS_KEY),
      { old: [{ text: 'moving', attachments: [] }] },
      'the stored queue stays under the session that has a record',
    );
    assert.equal(warnings.length, 1);
    save(queues, node('new', [prompt, { ...prompt, id: 'r', text: 'next' }]));
    assert.equal(await queues.flush(), true);
    assert.equal(attempts, 2, 'the record was stored again first');
    assert.deepEqual(Object.keys(kv.get(QUEUED_PROMPTS_KEY) as object), ['new']);
  });

  test('#379 review: records that failed together are tried again; one per key while waited for', async () => {
    const kv = new Map<string, unknown>();
    const queues = new QueuePersistence({
      get: (k) => kv.get(k),
      update: (k, v) => {
        kv.set(k, v);
        return Promise.resolve();
      },
    });
    const prompt = { id: 'q', text: 'p', attachments: [] };
    const node = (id: string) =>
      session({ record: { ...session().record, id }, queuedPrompts: [prompt] });
    let failing = true;
    let attempts = 0;
    const store = () => {
      attempts++;
      return failing ? Promise.reject(new Error('disk full')) : Promise.resolve();
    };
    queues.after(store, 'a');
    queues.after(store, 'a'); // the same session again: nothing added
    queues.after(store, 'b');
    assert.equal(attempts, 2, 'one attempt per key');
    save(queues, node('a'));
    assert.equal(await queues.flush(), false);
    failing = false;
    save(queues, node('b'));
    assert.equal(await queues.flush(), true, 'b failed with a: tried again, not a stale failure');
    assert.deepEqual(Object.keys(kv.get(QUEUED_PROMPTS_KEY) as object).sort(), ['a', 'b']);
  });

  test('#375: only turn updates show that the agent took the prompt being sent', () => {
    for (const kind of [
      'agent_message_chunk',
      'agent_thought_chunk',
      'tool_call',
      'plan',
      'user_message_chunk',
    ])
      assert.equal(
        showsTurn({ sessionUpdate: kind }, () => false),
        true,
        kind,
      );
    for (const kind of [
      'available_commands_update',
      'current_mode_update',
      'config_option_update',
      'session_info_update',
      'usage_update',
      'prompt_suggestions_update',
      // #379 review: a background command of an earlier turn, or another session, sends these at any time.
      'terminal_update',
      'terminal_output_chunk',
      'session_message',
      'session_message_chunk',
    ])
      assert.equal(
        showsTurn({ sessionUpdate: kind }, () => false),
        false,
        kind,
      );
  });

  test('#379 review: a tool call update counts only for a tool call the session did not have', () => {
    const known = (id: string) => id === 'old';
    for (const sessionUpdate of ['tool_call_update', 'tool_call_content_chunk']) {
      assert.equal(showsTurn({ sessionUpdate, toolCallId: 'old' }, known), false, 'earlier turn');
      assert.equal(showsTurn({ sessionUpdate, toolCallId: 'new' }, known), true, 'first seen now');
      assert.equal(showsTurn({ sessionUpdate }, known), false, 'no tool call id');
    }
  });
});
