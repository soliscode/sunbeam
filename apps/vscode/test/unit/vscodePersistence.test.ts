/*
 * Copyright 2027 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type * as vscode from 'vscode';
import { parseSavedHistory, parseSessionRecords } from '@soliscode/sunbeam-core/model/persistence';
import { type SessionRecord } from '@soliscode/sunbeam-core/model/types';
import { type Logger } from '@soliscode/sunbeam-core/util/logger';
import { createVscodePersistence } from '../../src/persistence/vscodePersistence';
import { vscodeSecretStore } from '../../src/persistence/vscodeSecretStore';

const noop = () => undefined;
const logger: Logger = { debug: noop, info: noop, warn: noop, error: noop };

function memento() {
  const data = new Map<string, unknown>();
  return {
    data,
    get: (key: string) => data.get(key),
    update: (key: string, value: unknown) => {
      data.set(key, value);
      return Promise.resolve();
    },
  };
}

suite('The VS Code host saves session data and secrets (#410)', () => {
  test('each kind of data goes where earlier versions kept it, and is read back from there', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-persistence-'));
    try {
      const workspaceState = memento();
      const globalState = memento();
      const transcriptDir = path.join(dir, 'transcripts');
      const create = () =>
        createVscodePersistence({ workspaceState, globalState, transcriptDir, logger });
      const record: SessionRecord = {
        id: 's',
        harnessId: 'claude',
        title: 'T',
        cwd: '/w',
        additionalDirectories: [],
        archived: false,
        createdAt: '2027-01-01T00:00:00Z',
        lastSeenAt: '2027-01-01T00:00:00Z',
      };
      const first = create();
      first.records.upsert(record);
      first.queues.save('s', [{ text: 'next', attachments: [] }]);
      await first.authMethods.set('claude', 'login');
      const history = { items: [], toolCalls: [], plans: [], interactions: [], terminals: [] };
      await first.transcripts.writeNow('s', () => history);
      await first.records.flush();
      await first.queues.flush();

      assert.deepEqual([...workspaceState.data.keys()].sort(), [
        'sunbeam.queuedPrompts',
        'sunbeam.sessionRecords',
      ]);
      assert.deepEqual([...globalState.data.keys()], ['sunbeam.authMethods']);
      assert.deepEqual(await fs.readdir(transcriptDir), ['s.json']);

      const second = create();
      assert.deepEqual(second.records.load(), [record]);
      assert.deepEqual(second.queues.get('s'), [{ text: 'next', attachments: [] }]);
      assert.equal(second.authMethods.get('claude'), 'login');
      const { savedAt, ...loaded } = (await second.transcripts.load('s'))!;
      assert.equal(typeof savedAt, 'string');
      assert.deepEqual(loaded, history);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('a stored transcript keeps its well-formed items; other data is not a transcript', () => {
    const divider = { kind: 'divider' };
    const saved = { version: 1, savedAt: '2027-01-01T00:00:00Z', items: [null, 'x', {}, divider] };
    assert.deepEqual(parseSavedHistory(saved)?.items, [divider]);
    for (const bad of [null, 'x', [], {}, { ...saved, version: 3 }, { ...saved, items: 'x' }])
      assert.equal(parseSavedHistory(bad), undefined);
  });

  test('stored records are read as copies, with a missing time filled in', () => {
    const stored = Object.freeze({ id: 'a', createdAt: '2027-01-01T00:00:00Z' });
    const [record] = parseSessionRecords([stored, null, { id: 1 }]);
    assert.deepEqual(record, { ...stored, lastSeenAt: '2027-01-01T00:00:00Z' });
    assert.equal('lastSeenAt' in stored, false);
  });

  test('queued prompts are saved as they were at save, whatever the caller does with its list', async () => {
    const workspaceState = memento();
    const { queues } = createVscodePersistence({
      workspaceState,
      globalState: memento(),
      transcriptDir: os.tmpdir(),
      logger,
    });
    const attachments = [{ uri: 'file:///w/a.ts', name: 'a.ts' }];
    const prompts = [{ text: 'keep', attachments }];
    queues.save('s', prompts);
    attachments.length = 0;
    prompts.length = 0;
    assert.equal(await queues.flush(), true);
    assert.deepEqual(workspaceState.data.get('sunbeam.queuedPrompts'), {
      s: [{ text: 'keep', attachments: [{ uri: 'file:///w/a.ts', name: 'a.ts' }] }],
    });
  });

  test('secrets go to SecretStorage, and its changes arrive as keys until disposed', async () => {
    const kv = new Map<string, string>();
    const listeners = new Set<(e: vscode.SecretStorageChangeEvent) => void>();
    const changed = (key: string) => {
      for (const l of listeners) l({ key });
    };
    const store = vscodeSecretStore({
      get: (key: string) => Promise.resolve(kv.get(key)),
      store: (key: string, value: string) => {
        kv.set(key, value);
        changed(key);
        return Promise.resolve();
      },
      delete: (key: string) => {
        kv.delete(key);
        changed(key);
        return Promise.resolve();
      },
      onDidChange: (listener: (e: vscode.SecretStorageChangeEvent) => void) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    } as unknown as vscode.SecretStorage);
    const seen: string[] = [];
    const sub = store.onDidChange((key) => seen.push(key));
    await store.store('a', '1');
    assert.equal(await store.get('a'), '1');
    await store.delete('a');
    assert.equal(await store.get('a'), undefined);
    sub.dispose();
    await store.store('b', '2');
    assert.deepEqual(seen, ['a', 'a']);
  });
});
