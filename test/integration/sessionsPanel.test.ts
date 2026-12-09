import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type InteractionBroker } from '../../src/acp/InteractionBroker';
import { type PermissionOutcome } from '../../src/acp/types';
import { type SolisCodeApi } from '../../src/extension';
import { type SessionsElement } from '../../src/views/SessionsTreeProvider';
import { MemorySink, ScriptedBroker, waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.soliscode-ai-coder';

/** Holds permission requests until the test releases them. */
class DeferredBroker implements InteractionBroker {
  private release: (() => void) | undefined;
  pending = 0;
  requestPermission(): Promise<PermissionOutcome> {
    this.pending++;
    return new Promise((resolve) => {
      this.release = () => {
        this.pending--;
        resolve({ outcome: 'selected', optionId: 'allow' });
      };
    });
  }
  elicit(): Promise<{ action: 'cancel' }> {
    return Promise.resolve({ action: 'cancel' });
  }
  answer(): void {
    this.release?.();
  }
}

suite('Sessions panel (integration)', () => {
  let api: SolisCodeApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const sinks: MemorySink[] = [];
  const config = () => vscode.workspace.getConfiguration('soliscodeAiCoder');

  const provider = () => api.sessionsPanel.provider;
  const sessionItem = (id: string) => provider().getTreeItem(provider().sessionElement(id));
  const fieldItems = (id: string) =>
    provider()
      .getChildren(provider().sessionElement(id))
      .map((e) => provider().getTreeItem(e));
  const idOf = (e: SessionsElement | undefined) =>
    e && e.type !== 'group' ? e.sessionId : undefined;
  const iconId = (item: vscode.TreeItem) => (item.iconPath as vscode.ThemeIcon).id;

  async function startViaNewSession(harnessId: string, title?: string): Promise<string> {
    return new FormDriver(api).createSession({
      harness: harnessId,
      folder: workspace,
      ...(title === undefined ? {} : { title }),
    });
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SolisCodeApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setPrompter(prompter);
    api.setInteractionBroker(new ScriptedBroker());
    api.connections.setLogSinkFactory(() => {
      const sink = new MemorySink();
      sinks.push(sink);
      return sink;
    });
    const harness = (id: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return {
        id,
        displayName: `Mock ${id}`,
        command: launch.command,
        args: launch.args,
        env: launch.env,
      };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-panel', 'panel-v1'),
        harness('mock-child', 'panel-child'),
        harness('mock-quota', 'quota'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () => !!api.registry.get('mock-child') && !!api.registry.get('mock-quota'),
      5000,
      'panel harnesses',
    );
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('log.level', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('contributes the view, commands and the built-in commands it relies on', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.soliscodeAiCoder');
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      'soliscodeAiCoder.newSession',
      'soliscodeAiCoder.openChat',
      'soliscodeAiCoder.renameSession',
      'soliscodeAiCoder.cancelTurn',
      'soliscodeAiCoder.closeSession',
      'soliscodeAiCoder.deleteSession',
      'soliscodeAiCoder.showArchived',
      'soliscodeAiCoder.refreshQuota',
      'revealInExplorer',
      'vscode.openFolder',
    ]) {
      assert.ok(commands.includes(id), id);
    }
    assert.ok(
      !commands.includes('soliscodeAiCoder.dev.startSession'),
      'phase-1 dev command removed',
    );
  });

  test('rows reflect title, harness and model live; only exposed categories; unknown cost', async () => {
    const id = await startViaNewSession('mock-panel');
    api.store.flush();
    let item = sessionItem(id);
    const folderName = workspace.split('/').pop();
    assert.equal(item.label, folderName, 'default title: the folder name (#34)');
    assert.equal(item.description, 'Mock Agent · Opus (Anthropic)');
    assert.equal(iconId(item), 'circle-outline');
    assert.equal(api.selection.sessionId, id, 'New Session selects the new row');

    await api.sessions.prompt(id, 'go');
    api.store.flush();
    item = sessionItem(id);
    assert.equal(item.label, folderName, 'session_info_update does not replace it (#34)');
    assert.equal(api.chat.panelFor(id)?.title, folderName, 'chat tab too');
    assert.equal(iconId(item), 'pass-filled', 'finished turn not seen yet');

    const fields = fieldItems(id);
    assert.deepEqual(
      fields.map((f) => f.label),
      ['Working Directory', 'Model', 'Thought Level', 'Mode', 'Context', 'Other Settings'],
      '#36: no Session ID, Speed or Model Config rows; Speed is under Other Settings',
    );
    const byLabel = new Map(fields.map((f) => [f.label, f]));
    assert.equal(byLabel.get('Mode')?.description, 'Default', 'legacy modes');
    assert.equal(byLabel.get('Other Settings')?.description, '1', 'Speed');
    assert.equal(
      byLabel.get('Context')?.description,
      '54k / 200k (27%) · —',
      'unknown cost, never $0',
    );
    assert.equal(byLabel.get('Working Directory')?.resourceUri?.fsPath, workspace);
  });

  test('Account Limits row: summary, one child per meter, quota/status_update, refresh (#51)', async () => {
    const id = await startViaNewSession('mock-quota');
    const limitsItem = () => fieldItems(id).find((f) => f.label === 'Account Limits');
    await waitFor(
      () => {
        api.store.flush();
        return !!limitsItem();
      },
      5000,
      'Account Limits row',
    );
    assert.equal(limitsItem()?.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.equal(
      limitsItem()?.description,
      'Extra usage · Spend cap unavailable (_paused) · $12.50 / $50.00',
      'the pool that cannot be used (unknown state) is the most constrained',
    );
    const limitsElement = provider()
      .getChildren(provider().sessionElement(id))
      .find((e) => e.type === 'field' && e.field === 'limits');
    assert.ok(limitsElement);
    const meters = () =>
      provider()
        .getChildren(limitsElement)
        .map((e) => provider().getTreeItem(e));
    assert.deepEqual(
      meters().map((m) => [m.label, iconId(m)]),
      [
        ['Plan usage · 5-hour limit', 'dashboard'],
        ['Plan usage · 7 days', 'warning'],
        ['Extra usage · Spend cap', 'error'],
      ],
    );
    assert.equal(provider().getParent(provider().getChildren(limitsElement)[0]!), limitsElement);

    await api.sessions.prompt(id, 'spend it all');
    await waitFor(
      () => {
        api.store.flush();
        return meters().length === 1;
      },
      5000,
      'quota/status_update replaces the snapshot',
    );
    assert.equal(limitsItem()?.description, '5-hour limit exhausted · 100%');
    await vscode.commands.executeCommand('soliscodeAiCoder.refreshQuota', limitsElement);
    assert.equal(api.store.getSession(id)?.quota?.pools.length, 1);
  });

  test('changing Model via the QuickPick sends session/set_config_option and the row updates', async () => {
    await config().update('log.level', 'trace', vscode.ConfigurationTarget.Global);
    const id = await startViaNewSession('mock-panel', 'Try another model');
    await api.sessions.prompt(id, 'go');
    api.store.flush();
    assert.equal(
      sessionItem(id).label,
      'Try another model',
      'a typed title survives the agent title',
    );
    assert.equal(api.chat.panelFor(id)?.title, 'Try another model');
    prompter.pickWith = (items) => items.find((i) => i.label === 'Qwen');
    await vscode.commands.executeCommand('soliscodeAiCoder.changeSetting', id, 'model');

    const shown = prompter.picks.at(-1)!;
    assert.deepEqual(
      shown.filter((i) => i.separator).map((i) => i.label),
      ['Anthropic', 'Local'],
      'groups shown as separators',
    );
    api.store.flush();
    const model = fieldItems(id).find((f) => f.label === 'Model');
    assert.equal(model?.description, 'Qwen (Local)', 'row updated from the response');
    assert.equal(sessionItem(id).description, 'Mock Agent · Qwen (Local)');
    const traffic = sinks.map((s) => s.text).join('\n');
    assert.match(
      traffic,
      /"method": "session\/set_config_option"[\s\S]*?"configId": "model"[\s\S]*?"value": "qwen"/,
    );
  });

  test("a child's requires_action shows on the parent row", async () => {
    const broker = new DeferredBroker();
    api.setInteractionBroker(broker);
    try {
      const id = await startViaNewSession('mock-child');
      const turn = api.sessions.prompt(id, 'go');
      await waitFor(() => broker.pending === 1, 5000, 'child permission');
      api.store.flush();
      assert.equal(api.store.get('child-1')?.state, 'requires_action');
      assert.equal(api.store.get(id)?.state, 'running', 'the parent itself is running');
      const item = sessionItem(id);
      assert.equal(iconId(item), 'question', 'aggregate state on the parent');
      assert.match(String(item.contextValue), /\bneedsAction\b/);
      broker.answer();
      await turn;
      api.store.flush();
      assert.notEqual(iconId(sessionItem(id)), 'question');
    } finally {
      api.setInteractionBroker(new ScriptedBroker());
    }
  });

  test('selection reveals an open chat tab, never opens one; double click opens', async () => {
    const a = await startViaNewSession('mock-panel');
    const b = await startViaNewSession('mock-panel');
    // New Session opens the new session's chat (phase 7): start from no tabs.
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !api.chat.isOpen(a) && !api.chat.isOpen(b), 3000, 'tabs closed');
    const reveals: [string, boolean][] = [];
    const original = api.chat.reveal.bind(api.chat);
    api.chat.reveal = (id, preserveFocus) => {
      reveals.push([id, preserveFocus]);
      return original(id, preserveFocus);
    };
    try {
      await vscode.commands.executeCommand('soliscodeAiCoder.openChat', a);
      assert.ok(api.chat.isOpen(a));
      const element = (id: string): SessionsElement => provider().sessionElement(id);

      await api.sessionsPanel.treeView.reveal(element(b), { select: true });
      await waitFor(() => api.selection.sessionId === b, 3000, 'select b');
      assert.equal(api.chat.isOpen(b), false, 'selecting never opens a chat tab');

      reveals.length = 0;
      await api.sessionsPanel.treeView.reveal(element(a), { select: true });
      await waitFor(() => reveals.some(([id]) => id === a), 3000, 'reveal a');
      assert.deepEqual(reveals.at(-1), [a, true], 'revealed with preserveFocus');

      await vscode.commands.executeCommand('soliscodeAiCoder.internal.click', b);
      assert.equal(api.chat.isOpen(b), false, 'single click does not open');
      await vscode.commands.executeCommand('soliscodeAiCoder.internal.click', b);
      assert.equal(api.chat.isOpen(b), true, 'double click opens the chat');
    } finally {
      api.chat.reveal = original;
    }
  });

  test('rename, pin and archive update the row; close disconnects', async () => {
    const id = await startViaNewSession('mock-panel');
    prompter.inputValue = 'Renamed';
    await vscode.commands.executeCommand('soliscodeAiCoder.renameSession', id);
    await vscode.commands.executeCommand('soliscodeAiCoder.pinSession', id);
    api.store.flush();
    assert.equal(sessionItem(id).label, 'Renamed');
    assert.match(String(sessionItem(id).description), /^\$\(pinned\) /);
    assert.equal(idOf(provider().getChildren()[0]), id, 'pinned sorts first');

    prompter.inputValue = '';
    await vscode.commands.executeCommand('soliscodeAiCoder.renameSession', id);
    api.store.flush();
    assert.notEqual(sessionItem(id).label, 'Renamed', 'empty rename restores the agent title');

    await vscode.commands.executeCommand('soliscodeAiCoder.archiveSession', id);
    api.store.flush();
    assert.ok(
      !provider()
        .getChildren()
        .some((e) => idOf(e) === id),
      'archived rows hidden',
    );
    await vscode.commands.executeCommand('soliscodeAiCoder.showArchived');
    assert.ok(
      provider()
        .getChildren()
        .some((e) => idOf(e) === id),
      'shown with Show Archived',
    );
    await vscode.commands.executeCommand('soliscodeAiCoder.hideArchived');

    api.store.flush();
    assert.equal(api.store.get(id)?.state, 'unknown', 'archiving closed the session');
    assert.equal(iconId(sessionItem(id)), 'archive');
    await vscode.commands.executeCommand('soliscodeAiCoder.unarchiveSession', id);
    await vscode.commands.executeCommand('soliscodeAiCoder.closeSession', id);
    api.store.flush();
    assert.equal(api.store.get(id)?.state, 'unknown');
    assert.equal(iconId(sessionItem(id)), 'debug-disconnect');
  });

  test('delete asks for confirmation and removes the session', async () => {
    const id = await startViaNewSession('mock-panel');
    prompter.confirmAnswer = false;
    await vscode.commands.executeCommand('soliscodeAiCoder.deleteSession', id);
    assert.ok(api.store.get(id), 'declined: kept');
    prompter.confirmAnswer = true;
    await vscode.commands.executeCommand('soliscodeAiCoder.deleteSession', id);
    assert.equal(api.store.get(id), undefined, 'deleted');
  });
});
