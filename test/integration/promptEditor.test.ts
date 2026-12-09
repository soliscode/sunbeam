import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.sunbeam';

/** #94: the composer's Edit button opens the prompt in a Markdown editor beside the chat. */
suite('Prompt editor (integration, #94)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = () => api.chat.rendered(sessionId);
  const editButton = () => rendered()?.composer?.tools.find((b) => b.action === 'edit-prompt');
  const tabs = () => api.promptEditors.tabsOf(sessionId);
  const promptEditor = () => {
    const editor = vscode.window.activeTextEditor;
    return editor?.document.uri.scheme === 'sunbeam-prompt' ? editor : undefined;
  };

  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `typed "${text}"`);
  }

  /** Clicks Edit with `text` in the composer and waits for the prompt editor. */
  async function openEditor(text: string): Promise<vscode.TextEditor> {
    await type(text);
    api.chat.testClick(sessionId, '[data-action="edit-prompt"]');
    await waitFor(() => promptEditor() !== undefined, 10_000, 'prompt editor active');
    return promptEditor()!;
  }

  async function replaceText(editor: vscode.TextEditor, text: string): Promise<void> {
    const doc = editor.document;
    const all = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
    assert.ok(
      await editor.edit((b) => {
        b.replace(all, text);
      }),
    );
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('prompt-editor');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-prompt-editor',
          displayName: 'Mock prompt editor',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-prompt-editor'), 5000, 'harness');
    sessionId = (await api.sessions.startSession('mock-prompt-editor', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('Edit opens the composer text in a Markdown editor beside the chat, with Send in the status bar', async () => {
    assert.deepEqual(
      { icon: editButton()?.icon, title: editButton()?.title, disabled: editButton()?.disabled },
      { icon: 'edit', title: 'Edit the prompt in an editor', disabled: false },
    );
    const editor = await openEditor('Draft with **bold**');
    assert.equal(editor.document.languageId, 'markdown');
    assert.equal(editor.document.getText(), 'Draft with **bold**');
    assert.equal(editor.document.isDirty, false);
    assert.match(tabs()[0]?.label ?? '', /^Prompt - .*\.md$/);
    const chatColumn = api.chat.panelFor(sessionId)?.viewColumn;
    assert.notEqual(editor.viewColumn, chatColumn, 'beside the chat');
    assert.equal(rendered()?.input, 'Draft with **bold**', 'the composer keeps its text');
    await waitFor(() => api.promptEditors.statusBar !== undefined, 5000, 'status bar item');
    const bar = api.promptEditors.statusBar;
    assert.ok(bar);
    assert.equal(bar.text, '$(send) Send Prompt');
    assert.match(bar.tooltip, /^Send the prompt to .+ \((Cmd|Ctrl)\+Enter\)$/);
  });

  test('Edit again focuses the open editor instead of opening another', async () => {
    const editor = promptEditor()!;
    const uri = editor.document.uri.toString();
    // Another text editor in the prompt editor's group hides it (an empty untitled one, so closing it asks
    // nothing); the chat stays visible.
    const other = await vscode.workspace.openTextDocument({ language: 'plaintext' });
    await vscode.window.showTextDocument(other, editor.viewColumn);
    await waitFor(() => promptEditor() === undefined, 5000, 'other editor active');
    await waitFor(() => api.promptEditors.statusBar === undefined, 5000, 'status bar item hidden');
    await openEditor('something else');
    assert.equal(tabs().length, 1);
    assert.equal(promptEditor()?.document.uri.toString(), uri);
    assert.equal(promptEditor()?.document.getText(), 'Draft with **bold**', 'its text is kept');
    await waitFor(() => api.promptEditors.statusBar !== undefined, 5000, 'status bar item back');
  });

  test('Send sends the edited text, empties the composer and closes the editor', async () => {
    const editor = promptEditor()!;
    await replaceText(editor, '# Plan\n\n- step one\n- step two');
    assert.equal(editor.document.isDirty, true);
    await vscode.commands.executeCommand('sunbeam.sendPrompt');
    await waitFor(() => tabs().length === 0, 10_000, 'editor closed');
    await waitFor(
      () =>
        rendered()?.items.some((i) => i.kind === 'user' && i.text.includes('step two')) === true,
      10_000,
      'prompt sent',
    );
    await waitFor(() => rendered()?.input === '', 5000, 'composer emptied');
    await waitFor(() => api.store.getSession(sessionId)?.state === 'idle', 10_000, 'turn ended');
  });

  test('Save keeps the edited text in the composer, and the editor then closes without a question', async () => {
    const editor = await openEditor('keep me');
    await replaceText(editor, 'kept text');
    assert.ok(await editor.document.save());
    await waitFor(() => rendered()?.input === 'kept text', 5000, 'composer has the saved text');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await waitFor(() => tabs().length === 0, 5000, 'editor closed');
    assert.equal(rendered()?.input, 'kept text');
  });

  test('closing without saving leaves the composer as it was, and brings back a dropped draft', async () => {
    let editor = await openEditor('original');
    await replaceText(editor, 'discarded edit');
    // "Don't Save" in VS Code's dialog: the edit is reverted, then the tab closes.
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await waitFor(() => tabs().length === 0, 5000, 'editor closed');
    assert.equal(rendered()?.input, 'original');

    editor = await openEditor('my draft');
    await type('');
    assert.equal(editor.document.getText(), 'my draft');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await waitFor(() => tabs().length === 0, 5000, 'editor closed');
    await waitFor(() => rendered()?.input === 'my draft', 5000, 'draft back in the composer');
  });

  test('Send refuses while the session is disconnected and keeps the editor; Edit is disabled', async () => {
    await openEditor('not yet');
    await api.sessions.close(sessionId);
    await waitFor(() => editButton()?.disabled === true, 10_000, 'Edit disabled');
    const input = tabs()[0]?.input;
    assert.ok(input instanceof vscode.TabInputText);
    await vscode.window.showTextDocument(input.uri);
    await vscode.commands.executeCommand('sunbeam.sendPrompt');
    assert.equal(tabs().length, 1, 'the editor stays open');
    assert.equal(
      rendered()?.items.some((i) => i.kind === 'user' && i.text.includes('not yet')),
      false,
    );
  });
});
