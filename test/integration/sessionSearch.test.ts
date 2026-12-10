import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

/** #77: Search Sessions finds titles and chat text, archived sessions too, and opens the chat at the match. */
suite('Search Sessions (integration)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);

  async function turn(text: string, n: number): Promise<void> {
    api.chat.testInput(sessionId, text);
    api.chat.testClick(sessionId, '.send');
    await waitFor(
      () =>
        (rendered()?.items.filter((i) => i.text.includes('End of the reply.')).length ?? 0) === n,
      15_000,
      `turn ${n} finished`,
    );
    await waitFor(() => api.store.get(sessionId)?.state === 'idle', 10_000, 'idle');
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('chat-scroll');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-search',
          displayName: 'Mock search',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-search'), 5000, 'search harness');
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    sessionId = (await api.sessions.startSession('mock-search', workspace)).id;
    api.store.updateRecord(sessionId, { titleOverride: 'Search target session' });
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
    await turn('needle-alpha in the first prompt', 1);
    await turn('second prompt', 2);
    await turn('third prompt', 3);
  });

  suiteTeardown(async () => {
    prompter.reset();
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
  });

  test('a picked match opens the chat scrolled to it', async () => {
    api.chat.testScroll(sessionId, 'bottom');
    await waitFor(() => rendered()?.scroll.atBottom === true, 5000, 'at the bottom');
    const target = rendered()!.items.find((i) => i.text.includes('needle-alpha'));
    assert.ok(target, 'the first prompt is rendered');

    prompter.reset();
    prompter.searchQuery = 'NEEDLE-alpha first';
    prompter.searchWith = (items) => items[0];
    await vscode.commands.executeCommand('sunbeam.searchSessions');
    const rows = prompter.picks[0]!;
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]!.label, '$(account) needle-alpha in the first prompt');
    assert.equal(rows[0]!.description, 'Search target session · prompt');
    assert.equal(rows[0]!.detail, 'Mock search');

    await waitFor(
      () => rendered()?.scroll.highlighted?.id === target.id,
      5000,
      'the match is highlighted',
    );
    const scroll = rendered()!.scroll;
    assert.equal(scroll.highlighted?.inView, true, 'the match is in view');
    assert.equal(scroll.atBottom, false, 'the view left the bottom');
  });

  test('a closed chat opens at the match once it has loaded', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !api.chat.isOpen(sessionId), 5000, 'chat closed');
    prompter.reset();
    prompter.searchQuery = 'needle-alpha';
    prompter.searchWith = (items) => items[0];
    await vscode.commands.executeCommand('sunbeam.searchSessions');
    await waitFor(
      () => {
        const r = rendered();
        const target = r?.items.find((i) => i.text.includes('needle-alpha'));
        return !!target && r?.scroll.highlighted?.id === target.id && r.scroll.highlighted.inView;
      },
      10_000,
      'the reopened chat shows the match',
    );
    assert.equal(rendered()!.scroll.atBottom, false);
  });

  test('titles and archived sessions are searched too', async () => {
    api.store.updateRecord(sessionId, { archived: true });
    try {
      prompter.reset();
      prompter.searchQuery = 'target session';
      await vscode.commands.executeCommand('sunbeam.searchSessions');
      const rows = prompter.picks[0]!;
      assert.deepEqual(
        rows.map((r) => [r.label, r.detail]),
        [['$(comment-discussion) Search target session', 'Mock search · archived']],
      );

      prompter.reset();
      prompter.searchQuery = 'no such text anywhere';
      await vscode.commands.executeCommand('sunbeam.searchSessions');
      assert.deepEqual(
        prompter.picks[0]!.map((r) => r.label),
        ['No session or chat matches "no such text anywhere"'],
      );
    } finally {
      api.store.updateRecord(sessionId, { archived: false });
    }
  });
});
