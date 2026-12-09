import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SolisCodeApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.soliscode-ai-coder';

/**
 * #62: keyboard shortcuts. Prompt history on ArrowUp / ArrowDown, Shift+Tab cycling the mode, Escape cancelling
 * the turn (after closing the completion list), Cmd/Ctrl+Esc toggling focus, and Alt+K adding the selection to the
 * last active chat without a picker.
 */
suite('Chat keyboard shortcuts (integration, #62)', function () {
  this.timeout(60_000);
  let api: SolisCodeApi;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('soliscodeAiCoder');
  const rendered = () => api.chat.rendered(sessionId);
  const session = () => api.store.getSession(sessionId);

  async function type(text: string): Promise<void> {
    api.chat.testInput(sessionId, text);
    await waitFor(() => rendered()?.input === text, 10_000, `typed "${text}"`);
  }

  async function key(name: string, expectInput: string, options: { shift?: boolean } = {}) {
    api.chat.testKey(sessionId, name, options);
    await waitFor(() => rendered()?.input === expectInput, 5000, `${name} → "${expectInput}"`);
  }

  async function sendAndWait(text: string): Promise<void> {
    await type(text);
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(
      () =>
        rendered()?.items.some((i) => i.kind === 'agent' && i.text.includes(`Done ${text}.`)) ===
          true && session()?.state === 'idle',
      10_000,
      `reply to "${text}"`,
    );
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SolisCodeApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('keyboard');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-keyboard',
          displayName: 'Mock keyboard',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-keyboard'), 5000, 'keyboard harness');
    sessionId = (await api.sessions.startSession('mock-keyboard', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('ArrowUp / ArrowDown recall the prompts sent and bring the draft back', async () => {
    await sendAndWait('first');
    await sendAndWait('second');
    await type('my draft');
    await key('ArrowUp', 'second');
    await key('ArrowUp', 'first');
    api.chat.testKey(sessionId, 'ArrowUp');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(rendered()?.input, 'first', 'nothing older: stays');
    await key('ArrowDown', 'second');
    await key('ArrowDown', 'my draft');
    await type('');
  });

  test('Shift+Tab switches to the next mode, wrapping around', async () => {
    assert.equal(session()?.modes?.current, 'default');
    api.chat.testKey(sessionId, 'Tab', { shift: true });
    await waitFor(() => session()?.modes?.current === 'plan', 5000, 'plan mode');
    api.chat.testKey(sessionId, 'Tab', { shift: true });
    await waitFor(() => session()?.modes?.current === 'default', 5000, 'back to default');
  });

  test('Escape closes the completion list first, then cancels the running turn', async () => {
    await type('long task');
    api.chat.testKey(sessionId, 'Enter');
    await waitFor(() => session()?.state === 'running', 10_000, 'turn running');
    await type('/rev');
    await waitFor(() => rendered()?.suggestions !== undefined, 5000, 'completion list');
    api.chat.testKey(sessionId, 'Escape');
    await waitFor(() => rendered()?.suggestions === undefined, 5000, 'list closed');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(session()?.state, 'running', 'the first Escape only closed the list');
    api.chat.testKey(sessionId, 'Escape');
    await waitFor(
      () => session()?.state === 'idle' && session()?.stopReason === 'cancelled',
      10_000,
      'turn cancelled',
    );
    await type('');
  });

  test('Cmd/Ctrl+Esc goes from the editor to the last active chat and back', async () => {
    const doc = await vscode.workspace.openTextDocument({ content: 'hello\nworld' });
    await vscode.window.showTextDocument(doc);
    await waitFor(() => api.chat.activeChat() === undefined, 5000, 'editor active');
    await vscode.commands.executeCommand('soliscodeAiCoder.toggleChatFocus');
    await waitFor(() => api.chat.activeChat() === sessionId, 5000, 'chat active');
    await vscode.commands.executeCommand('soliscodeAiCoder.toggleChatFocus');
    await waitFor(
      () => api.chat.activeChat() === undefined && vscode.window.activeTextEditor?.document === doc,
      5000,
      'back in the editor',
    );
  });

  test('Alt+K adds the selection to the last active chat without asking which session', async () => {
    // A second connected session: without a target the command would show a picker.
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const other = (await api.sessions.startSession('mock-keyboard', workspace)).id;
    const doc = await vscode.workspace.openTextDocument({ content: 'alpha\nbeta\ngamma' });
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(1, 0, 2, 5);
    const picked = await Promise.race([
      Promise.resolve(vscode.commands.executeCommand('soliscodeAiCoder.addSelectionToChat')).then(
        () => 'done',
      ),
      new Promise((r) => {
        setTimeout(() => {
          r('picker shown');
        }, 5000);
      }),
    ]);
    if (picked !== 'done') await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    assert.equal(picked, 'done', 'no session picker');
    await waitFor(() => rendered()?.attachments.length === 1, 10_000, 'attachment chip');
    assert.match(rendered()!.attachments[0]!, /:2-3$/);
    assert.equal(api.chat.isOpen(other), false, 'the other session was not used');
  });
});
