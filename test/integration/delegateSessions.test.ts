import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { delegateOf } from '../../src/model/types';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

/** #29: delegate sessions nest under their caller, are read-only in the chat and end with it. */
suite('Delegate sessions (integration, #29)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let dir: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setInteractionBroker(undefined);
    api.setPrompter(prompter);
    const harness = (id: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return { id, displayName: id, command: launch.command, args: launch.args, env: launch.env };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-delegate-caller', 'temp-no-marker'),
        harness('mock-delegate-codex', 'delegate-edit'),
        harness('mock-delegate-slow', 'temp-slow'),
        harness('mock-delegate-live', 'delegate-no-resume'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-delegate-slow'), 5000, 'harnesses');
    const workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    await fs.mkdir(path.join(workspace, '.git-tests'), { recursive: true });
    dir = await fs.realpath(await fs.mkdtemp(path.join(workspace, '.git-tests', 'delegate-')));
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    for (const s of api.store.topLevel())
      if (s.record.cwd === dir && !s.record.delegate) await api.sessions.forget(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const start = (callerId: string, harnessId: string) =>
    api.delegateSessions.start({
      callerId,
      harnessId,
      cwd: dir,
      additionalDirectories: [],
      title: `Write it · ${harnessId}`,
      prompt: 'Write delegated.txt.',
    });

  test('a delegate shows in a Delegates node under its caller, with its own menus, and a read-only chat', async () => {
    const caller = (await api.sessions.startSession('mock-delegate-caller', dir)).id;
    const { delegateId, done } = await start(caller, 'mock-delegate-codex');
    const result = await done;
    assert.equal(result.state, 'done', result.error);
    assert.deepEqual(result.changedFiles, ['delegated.txt']);

    const provider = api.sessionsPanel.provider;
    await waitFor(
      () =>
        provider.getChildren(provider.sessionElement(caller)).some((e) => e.type === 'delegates'),
      5000,
      'Delegates node',
    );
    const roots = provider.getChildren();
    assert.ok(
      !roots.some((e) => e.type === 'session' && e.sessionId === delegateId),
      'not a root row',
    );
    const node = provider.delegatesElement(caller);
    assert.equal(provider.getTreeItem(node).description, '1');
    assert.deepEqual(provider.getChildren(node), [provider.sessionElement(delegateId)]);
    assert.equal(provider.getParent(provider.sessionElement(delegateId)), node);
    const row = provider.getTreeItem(provider.sessionElement(delegateId));
    assert.match(String(row.contextValue), /^sunbeam\.delegateSession\b/);
    assert.match(String(row.description), /^Mock Delegate · finished$/);
    assert.ok(
      !provider.getChildren(provider.sessionElement(delegateId)).some((e) => e.type === 'config'),
      "no Config: its settings are not the user's to change",
    );
    // Reveal works through getParent: the caller's row expands to the delegate.
    await api.sessionsPanel.treeView.reveal(provider.sessionElement(delegateId), { select: true });

    api.chat.open(delegateId);
    await waitFor(() => api.chat.rendered(delegateId) !== undefined, 10_000, 'chat');
    await waitFor(
      () =>
        /Delegate of .* — finished, read-only/.test(api.chat.rendered(delegateId)?.banner ?? ''),
      10_000,
      'banner',
    );
    assert.equal(api.chat.rendered(delegateId)?.composerVisible, false);
  });

  test('the host refuses messages from a delegate chat that would prompt or reconfigure it', async () => {
    const caller = (await api.sessions.startSession('mock-delegate-caller', dir)).id;
    // This harness cannot resume, so the delegate stays connected: a prompt would reach the agent.
    const { delegateId, done } = await start(caller, 'mock-delegate-live');
    assert.equal((await done).state, 'done');
    assert.equal(api.store.getSession(delegateId)?.connected, true);
    api.chat.open(delegateId);
    await waitFor(() => api.chat.rendered(delegateId) !== undefined, 10_000, 'chat');
    // The webview is untrusted: these come from it whatever it shows.
    await api.chat.testReceive(delegateId, {
      type: 'send',
      text: 'from the user',
      attachmentIds: [],
    });
    await api.chat.testReceive(delegateId, { type: 'applySetting', text: '/compact' });
    await new Promise((res) => setTimeout(res, 300));
    const prompts = (api.store.getSession(delegateId)?.transcript ?? []).flatMap((t) =>
      t.kind === 'message' && t.role === 'user' ? [t.text] : [],
    );
    assert.deepEqual(prompts, ['Write delegated.txt.']);
    await api.sessions.close(caller);
  });

  test('closing the caller cancels a running delegate turn; deleting it removes the delegate', async () => {
    const caller = (await api.sessions.startSession('mock-delegate-caller', dir)).id;
    const { delegateId, done } = await start(caller, 'mock-delegate-slow');
    await waitFor(() => api.store.getSession(delegateId)?.state === 'running', 10_000, 'running');
    assert.equal(api.delegateSessions.runningFor(caller), 1);
    await api.sessions.close(caller);
    assert.equal((await done).state, 'cancelled');
    assert.equal(delegateOf(api.store.getSession(delegateId)!.record)?.turn?.state, 'cancelled');
    await api.sessions.forget(caller);
    await waitFor(() => !api.store.getSession(delegateId), 10_000, 'delegate removed');
  });
});
