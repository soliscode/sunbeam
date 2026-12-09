import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SolisCodeApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.soliscode-ai-coder';

/** The ACP v2 paths of the chat view (#25): git-patch diffs, agent terminals, turns ending in `state_update`. */
suite('Chat view, ACP v2 (integration)', function () {
  this.timeout(60_000);
  let api: SolisCodeApi;
  let workspace: string;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('soliscodeAiCoder');
  const rendered = () => api.chat.rendered(sessionId);
  const items = () => rendered()?.items ?? [];
  const text = () =>
    items()
      .map((i) => i.text)
      .join('\n');
  const toolItem = (title: string) =>
    items().find((i) => i.kind === 'tool' && i.text.includes(title));
  const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;

  /** Clicks `selector` inside the tool-call item titled `title`. */
  async function clickInTool(title: string, selector: string): Promise<void> {
    await waitFor(() => toolItem(title) !== undefined, 10_000, `tool call "${title}" rendered`);
    const id = toolItem(title)!.id;
    api.chat.testClick(sessionId, `[data-id=${JSON.stringify(id)}] ${selector}`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SolisCodeApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    // v2.txt matches the patch (reverse-applies); stale.txt changed since the edit (it does not).
    await fs.writeFile(path.join(workspace, 'v2.txt'), 'one\nTWO\nthree\n');
    await fs.writeFile(path.join(workspace, 'stale.txt'), 'rewritten since\n');
    api.setInteractionBroker(undefined);
    await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
    const launch = mockLaunch('chat-v2');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-chat-v2',
          displayName: 'Mock chat v2',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-chat-v2'), 5000, 'v2 chat harness');
    sessionId = (await api.sessions.startSession('mock-chat-v2', workspace)).id;
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('experimental.protocolV2', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await Promise.all(
      ['v2.txt', 'stale.txt'].map((f) => fs.rm(path.join(workspace, f), { force: true })),
    );
  });

  test('a v2 turn: streamed terminal output, composer disabled until the idle state_update', async () => {
    const session = api.store.get(sessionId);
    assert.ok(session?.kind === 'session');
    assert.equal(session.protocolVersion, 2, 'the session negotiated ACP v2');
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');

    const composer: boolean[] = [];
    const terminal: string[] = [];
    const watch = setInterval(() => {
      const enabled = rendered()?.composerEnabled;
      if (enabled !== undefined && composer.at(-1) !== enabled) composer.push(enabled);
      const t = toolItem('Run npm test')?.text;
      if (t !== undefined && terminal.at(-1) !== t) terminal.push(t);
    }, 20);
    try {
      api.chat.testInput(sessionId, 'go v2');
      api.chat.testClick(sessionId, '.send');
      await waitFor(() => text().includes('go v2'), 10_000, 'user_message rendered');
      await waitFor(() => text().includes('All done in v2.'), 10_000, 'final agent message');
      await waitFor(() => api.store.get(sessionId)?.state === 'idle', 10_000, 'idle state');
      await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer re-enabled');
    } finally {
      clearInterval(watch);
    }

    assert.equal(api.store.get(sessionId)?.stopReason, 'end_turn');
    assert.deepEqual(composer, [true, false, true], 'composer enabled → disabled → enabled');

    // The first chunks (a multi-byte character split across two of them) show before the rest arrives.
    const early = terminal.find((t) => t.includes('first line') && !t.includes('second line'));
    assert.ok(early, `output streamed (saw ${JSON.stringify(terminal)})`);
    assert.match(early, /price €5/, 'UTF-8 decoded across chunks');
    const final = toolItem('Run npm test')?.text ?? '';
    assert.match(final, /first line[\s\S]*second line/);
    assert.match(final, /exit 0/);
  });

  test('the edit-diff link reconstructs the left side from the git patch', async () => {
    await clickInTool('Edit v2.txt', '[data-action="open-diff"]');
    await waitFor(() => activeTab()?.input instanceof vscode.TabInputTextDiff, 5000, 'diff tab');
    const input = activeTab()?.input as vscode.TabInputTextDiff;
    assert.equal(input.original.scheme, 'soliscode-edit', 'left side reconstructed');
    assert.equal(input.modified.scheme, 'file', 'right side is the file itself');
    assert.equal(input.modified.fsPath, path.join(workspace, 'v2.txt'));
    const left = await vscode.workspace.openTextDocument(input.original);
    assert.equal(left.getText(), 'one\ntwo\nthree\n');
    assert.match(activeTab()?.label ?? '', /^v2\.txt \(edit/);
  });

  test('a stale patch opens the patch document instead', async () => {
    api.chat.open(sessionId);
    await clickInTool('Edit stale.txt', '[data-action="open-diff"]');
    await waitFor(
      () => vscode.window.activeTextEditor?.document.uri.path.endsWith('/stale.txt.diff') === true,
      5000,
      'patch document',
    );
    const doc = vscode.window.activeTextEditor!.document;
    assert.equal(doc.uri.scheme, 'soliscode-edit');
    assert.equal(doc.languageId, 'diff');
    assert.match(doc.getText(), /-before\n\+after/);
  });
});
