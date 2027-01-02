/*
 * Copyright 2027 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

suite('Respond to Pending Request (integration, #410)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  /** Runs the command and repeats the VS Code command `key` until the picker it opened has closed. */
  async function respondWith(key: string): Promise<void> {
    const state = { done: false };
    const command = Promise.resolve(
      vscode.commands.executeCommand('sunbeam.respondToPendingRequest'),
    ).finally(() => (state.done = true));
    await waitFor(
      () => {
        if (!state.done) void vscode.commands.executeCommand(key);
        return state.done;
      },
      10_000,
      'the picker closed',
    );
    await command;
  }

  suiteSetup(async () => {
    api = await vscode.extensions.getExtension<SunbeamApi>('soliscode.sunbeam')!.activate();
    api.setInteractionBroker(undefined);
    const { command, args, env } = mockLaunch('chat-v1');
    await config().update(
      'harnesses',
      [{ id: 'mock-respond', displayName: 'Mock respond', command, args, env }],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-respond'), 5000, 'harness');
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    sessionId = (await api.sessions.startSession('mock-respond', workspace)).id;
  });

  suiteTeardown(async () => {
    await api.sessions.close(sessionId);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
  });

  test('dismissing the picker keeps the request pending; picking an option answers it', async () => {
    const pending = () => api.store.get(sessionId)?.pendingRequests ?? [];
    const turn = api.sessions.prompt(sessionId, 'please edit');
    await waitFor(() => pending().length === 1, 20_000, 'permission request');
    const key = pending()[0]!.key;

    await respondWith('workbench.action.closeQuickOpen');
    assert.deepEqual(
      pending().map((p) => p.key),
      [key],
      'still pending',
    );

    const detail = api.store.interaction(key)?.detail;
    assert.ok(detail?.kind === 'permission');
    await respondWith('workbench.action.acceptSelectedQuickOpenItem');
    await waitFor(() => !pending().some((p) => p.key === key), 5000, 'answered');
    assert.equal(api.store.interaction(key)?.outcome, detail.options[0]?.name);
    // The scenario goes on with a question: not part of this test.
    await api.sessions.cancel(sessionId);
    await turn;
  });
});
