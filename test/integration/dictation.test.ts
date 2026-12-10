import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type EditorDictation } from '../../src/chat/dictation';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

suite('Dictation (integration, #89)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('composer-row');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-dictation',
          displayName: 'Mock dictation',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-dictation'), 5000, 'dictation harness');
    sessionId = (await api.sessions.startSession('mock-dictation', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => api.chat.rendered(sessionId)?.composerEnabled === true, 10_000, 'ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  /** The test VS Code has no microphone: a fake Editor Dictation records the calls. */
  const calls: string[] = [];
  const fake: EditorDictation = {
    start: () => {
      calls.push('start');
      return Promise.resolve();
    },
    stop: () => {
      calls.push('stop');
      return Promise.resolve();
    },
  };
  const rendered = () => api.chat.rendered(sessionId);
  const mic = () => rendered()?.composer?.tools.find((b) => b.action === 'dictate');
  const scratch = () =>
    vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .find(
        (t) => t.input instanceof vscode.TabInputText && t.input.uri.path === 'Sunbeam Dictation',
      );
  const scratchDocument = () =>
    vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === 'untitled' && d.uri.path === 'Sunbeam Dictation',
    );
  /** What Editor Dictation would type. */
  async function speak(text: string): Promise<void> {
    await waitFor(() => !!scratchDocument(), 5000, 'scratch document');
    const edit = new vscode.WorkspaceEdit();
    edit.insert(scratchDocument()!.uri, new vscode.Position(0, 0), text);
    assert.ok(await vscode.workspace.applyEdit(edit));
  }
  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `typed "${text}"`);
  }

  setup(() => {
    calls.length = 0;
    api.dictation.editorDictation = fake;
  });

  teardown(async () => {
    if (api.dictation.active) await vscode.commands.executeCommand('sunbeam.dictation.cancel');
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'chat shown again');
  });

  test('the mic button sits after Edit and says where the audio goes', () => {
    const tools = rendered()?.composer?.tools.map((b) => b.action) ?? [];
    assert.equal(tools.at(-1), 'dictate');
    assert.equal(tools.at(-2), 'edit-prompt');
    assert.equal(mic()?.icon, 'mic');
    assert.match(mic()?.title ?? '', /Editor Dictation.*wherever VS Code's dictation sends it/);
  });

  test('mic → scratch editor in the chat group → Insert into Chat puts the text at the cursor', async () => {
    await type('Please');
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => !!scratch(), 5000, 'scratch editor');
    assert.equal(scratch()?.group.viewColumn, api.chat.chatColumn(sessionId), "the chat's group");
    await waitFor(() => calls.length > 0, 5000, 'Editor Dictation started');
    assert.deepEqual(calls, ['start']);
    // The scratch editor covers the chat (hidden chats are destroyed); the pressed mic shows in the prompt
    // editor test, which keeps its webview.

    await speak('fix the failing test ');
    await vscode.commands.executeCommand('sunbeam.dictation.insert');
    await waitFor(() => rendered()?.input === 'Please fix the failing test', 5000, 'inserted');
    assert.deepEqual(calls, ['start', 'stop']);
    assert.equal(scratch(), undefined, 'scratch editor closed without a save prompt');
    assert.equal(api.dictation.active, undefined);
    await waitFor(() => mic()?.icon === 'mic', 5000, 'mic released');
  });

  test('the mic again inserts; Cancel and closing the scratch editor discard', async () => {
    await type('');
    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await speak('first');
    // The mic again (the chat itself is covered by the scratch editor, so through the same entry point).
    await api.dictation.toggle({ kind: 'chat', sessionId });
    await waitFor(() => rendered()?.input === 'first', 5000, 'the mic inserted');

    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await speak('discarded');
    await vscode.commands.executeCommand('sunbeam.dictation.cancel');
    await waitFor(() => !scratch() && api.dictation.active === undefined, 5000, 'cancelled');
    await waitFor(() => rendered()?.input === 'first', 10_000, 'Cancel left the draft alone');

    api.chat.testClick(sessionId, '[data-action="dictate"]');
    await waitFor(() => !!scratch(), 5000, 'scratch editor');
    // Empty, so closing it needs no save prompt.
    await vscode.window.tabGroups.close(scratch()!);
    await waitFor(() => api.dictation.active === undefined, 5000, 'closing cancels');
    await waitFor(() => mic()?.icon === 'mic', 5000, 'mic released');
    await waitFor(() => rendered()?.input === 'first', 10_000, 'closing left the draft alone');
  });

  test('a typed draft and its cursor survive the chat tab being hidden', async () => {
    await type('keep this draft');
    const column = api.chat.chatColumn(sessionId);
    const other = await vscode.workspace.openTextDocument({ content: 'covers the chat' });
    await vscode.window.showTextDocument(other, {
      viewColumn: column ?? vscode.ViewColumn.Active,
      preview: false,
    });
    await waitFor(() => rendered() === undefined, 5000, 'chat hidden (its webview is destroyed)');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.input === 'keep this draft', 10_000, 'draft restored');
  });

  test('a failed start closes the scratch editor', async () => {
    api.dictation.editorDictation = {
      start: () => Promise.reject(new Error('no speech provider')),
      stop: () => Promise.resolve(),
    };
    await api.dictation.toggle({ kind: 'chat', sessionId });
    await waitFor(() => api.dictation.active === undefined && !scratch(), 5000, 'cleaned up');
  });

  test('the prompt editor has a mic too and gets the text at its cursor', async () => {
    await type('Draft');
    api.chat.testClick(sessionId, '[data-action="edit-prompt"]');
    const editor = () => api.promptEditors.rendered(sessionId);
    await waitFor(() => editor()?.text === 'Draft', 10_000, 'prompt editor');
    assert.ok(editor()?.toolbar.some((b) => b.action === 'dictate' && !b.hidden));
    api.promptEditors.testClick(sessionId, '[data-action="dictate"]');
    await speak('with more detail');
    await waitFor(
      () => editor()?.toolbar.find((b) => b.action === 'dictate')?.pressed === true,
      5000,
      'pressed',
    );
    await vscode.commands.executeCommand('sunbeam.dictation.insert');
    await waitFor(() => editor()?.text === 'Draft with more detail', 5000, 'inserted');
    api.promptEditors.testClick(sessionId, '[data-action="cancel"]');
    await waitFor(() => !api.promptEditors.panelFor(sessionId), 5000, 'closed');
    await waitFor(() => rendered()?.input === 'Draft', 10_000, 'the composer is untouched');
  });
});
