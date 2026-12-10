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

  /**
   * The chat stays away from the bottom and does not follow new content once item heights have settled (right after
   * the jump, `content-visibility` placeholders can make a chat scrolled to its top report "at the bottom").
   */
  async function staysOffBottom(id: string): Promise<void> {
    await waitFor(
      () => {
        const s = api.chat.rendered(id)?.scroll;
        return !!s && s.overflows && !s.atBottom && !s.pinned;
      },
      5000,
      'the chat stays at the match, not at the bottom',
    );
  }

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
    const harness = (id: string, displayName: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return { id, displayName, command: launch.command, args: launch.args, env: launch.env };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-search', 'Mock search', 'chat-scroll'),
        harness('mock-search-replay', 'Mock search replay', 'search-replay'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () => !!api.registry.get('mock-search') && !!api.registry.get('mock-search-replay'),
      5000,
      'search harnesses',
    );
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
    await config().update('reconnectOnStartup', undefined, vscode.ConfigurationTarget.Global);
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
    assert.equal(rendered()!.scroll.highlighted?.inView, true, 'the match is in view');
    await staysOffBottom(sessionId);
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
    await staysOffBottom(sessionId);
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

  // Last: it reloads every session.
  test('a restored session: the replay rebuilds the chat, which scrolls to the match again', async () => {
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const id = (await api.sessions.startSession('mock-search-replay', workspace)).id;
    await api.sessions.prompt(id, 'search replay prompt');
    await waitFor(() => api.store.get(id)?.state === 'idle', 10_000, 'idle');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await config().update('reconnectOnStartup', false, vscode.ConfigurationTarget.Global);
    await (
      await api.simulateReload()
    ).reconnected;
    assert.equal(api.store.getSession(id)?.history, 'cache');
    const cached = api.store
      .get(id)!
      .transcript.find((t) => t.kind === 'message' && t.text.startsWith('needle-replay'));
    assert.ok(cached, 'the match is in the cache');

    prompter.reset();
    prompter.searchQuery = 'needle-replay';
    prompter.searchWith = (items) => items[0];
    await vscode.commands.executeCommand('sunbeam.searchSessions');
    assert.equal(prompter.picks[0]!.length, 1, JSON.stringify(prompter.picks[0]));

    // Opening the chat reconnects the session; `session/load` replays after 1.5 s and replaces the cached items.
    await waitFor(
      () => api.store.getSession(id)?.history === 'replay' && !api.store.isReplaying(id),
      15_000,
      'replayed',
    );
    assert.ok(
      !api.store.get(id)!.transcript.includes(cached),
      'the replay replaced the cached item',
    );
    await waitFor(
      () => {
        const r = api.chat.rendered(id);
        const target = r?.items.find((i) => i.text.includes('needle-replay'));
        return !!target && r?.scroll.highlighted?.id === target.id && r.scroll.highlighted.inView;
      },
      10_000,
      'the replayed match is highlighted and in view',
    );
    await staysOffBottom(id);
  });
});
