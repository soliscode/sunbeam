import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type InteractionBroker } from '../../src/acp/InteractionBroker';
import { type PermissionOutcome } from '../../src/acp/types';
import { type SunbeamApi } from '../../src/extension';
import { type SessionsElement } from '../../src/views/SessionsTreeProvider';
import { MemorySink, ScriptedBroker, waitFor } from '../support/fakes';
import { codiconOf } from '../support/treeIcons';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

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
  let api: SunbeamApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const sinks: MemorySink[] = [];
  const config = () => vscode.workspace.getConfiguration('sunbeam');

  const provider = () => api.sessionsPanel.provider;
  const sessionItem = (id: string) => provider().getTreeItem(provider().sessionElement(id));
  /** The rows under the session's Config node (#103). */
  const fieldItems = (id: string) =>
    provider()
      .getChildren(provider().configElement(id))
      .map((e) => provider().getTreeItem(e));
  const idOf = (e: SessionsElement | undefined) =>
    e && e.type !== 'group' ? e.sessionId : undefined;
  const iconId = codiconOf;

  async function startViaNewSession(harnessId: string, title?: string): Promise<string> {
    return new FormDriver(api).createSession({
      harness: harnessId,
      folder: workspace,
      ...(title === undefined ? {} : { title }),
    });
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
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
    await vscode.commands.executeCommand('workbench.view.extension.sunbeam');
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      'sunbeam.newSession',
      'sunbeam.openChat',
      'sunbeam.renameSession',
      'sunbeam.cancelTurn',
      'sunbeam.closeSession',
      'sunbeam.deleteSession',
      'sunbeam.showArchived',
      'sunbeam.refreshQuota',
      'revealInExplorer',
      'vscode.openFolder',
    ]) {
      assert.ok(commands.includes(id), id);
    }
    assert.ok(!commands.includes('sunbeam.dev.startSession'), 'phase-1 dev command removed');
  });

  test('rows reflect title, harness and model live; only exposed categories; unknown cost', async () => {
    const id = await startViaNewSession('mock-panel');
    api.store.flush();
    let item = sessionItem(id);
    const folderName = workspace.split('/').pop();
    assert.equal(item.label, folderName, 'default title: the folder name (#34)');
    assert.equal(
      item.description,
      'Mock Agent · Opus (High)',
      '#98: model (effort), no provider group',
    );
    assert.equal(iconId(item), 'circle-outline');
    assert.equal(api.selection.sessionId, id, 'New Session selects the new row');

    await api.sessions.prompt(id, 'go');
    api.store.flush();
    item = sessionItem(id);
    assert.equal(item.label, folderName, 'session_info_update does not replace it (#34)');
    assert.equal(api.chat.panelFor(id)?.title, folderName, 'chat tab too');
    assert.equal(iconId(item), 'pass-filled', 'finished turn not seen yet');

    const children = provider().getChildren(provider().sessionElement(id));
    assert.deepEqual(
      children.map((e) => e.type),
      ['config'],
      '#103: a Config node; no Subagents node without subagents',
    );
    const config = provider().getTreeItem(children[0]!);
    assert.equal(config.label, 'Config');
    assert.equal(config.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
    assert.deepEqual(config.iconPath, new vscode.ThemeIcon('settings-gear'));
    assert.equal(provider().getParent(children[0]!), provider().sessionElement(id));
    const fields = fieldItems(id);
    assert.equal(provider().getParent(provider().getChildren(children[0])[0]!), children[0]);
    assert.deepEqual(
      fields.map((f) => f.label),
      [workspace, 'Opus (High)', 'Default', '54k / 200k (27%) · —', 'Other Settings'],
      '#36, #98: values with icons; no Session ID, Speed, Model Config or Thought Level rows',
    );
    assert.deepEqual(
      fields.map((f) =>
        f.iconPath instanceof vscode.ThemeIcon ? f.iconPath.id : typeof f.iconPath,
      ),
      ['folder', 'hubot', 'play', 'pie-chart', 'settings-gear'],
      'codicons on every row, so all sessions line up (#100); robot for every agent (#99)',
    );
    assert.equal(
      fields[0]?.resourceUri,
      undefined,
      '#100: with a resourceUri VS Code draws the file icon theme folder, which Seti lacks',
    );
    assert.equal(
      fields[4]?.description,
      '2',
      'Speed and Agent Instructions (#55; this mock does not support them) are under Other Settings',
    );
    assert.match(fields[4].tooltip as string, /Agent Instructions: Not supported by agent/);
    assert.equal(fields[4].accessibilityInformation, undefined, 'named rows need no extra label');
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
    assert.deepEqual(limitsItem()?.iconPath, new vscode.ThemeIcon('dashboard'), '#100');
    assert.equal(
      limitsItem()?.description,
      'Extra usage · Spend cap unavailable (_paused) · $12.50 / $50.00',
      'the pool that cannot be used (unknown state) is the most constrained',
    );
    const limitsElement = provider()
      .getChildren(provider().configElement(id))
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
    await vscode.commands.executeCommand('sunbeam.refreshQuota', limitsElement);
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
    await vscode.commands.executeCommand('sunbeam.changeSetting', id, 'model');

    const shown = prompter.picks.at(-1)!;
    assert.deepEqual(
      shown.filter((i) => i.separator).map((i) => i.label),
      ['Anthropic', 'Local'],
      'groups shown as separators',
    );
    api.store.flush();
    const model = fieldItems(id).find((f) =>
      f.accessibilityInformation?.label.startsWith('Model: '),
    );
    assert.equal(model?.label, 'Qwen (High)', 'row updated from the response');
    const tooltip = model.tooltip;
    assert.ok(typeof tooltip === 'string');
    assert.match(tooltip, /^Model: Qwen \(Local\)/, 'the provider in the tooltip');
    assert.equal(sessionItem(id).description, 'Mock Agent · Qwen (High)');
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
      // The scenario's subagent ID is unique across the mock scenarios: ACP IDs are only unique per agent, so
      // a `child-1` left by another suite's session would be kept and this one ignored (#20, #142).
      const child = api.store.get('panel-child-1');
      assert.equal(
        child?.kind === 'subagent' ? child.parentId : undefined,
        id,
        'the subagent belongs to this session',
      );
      assert.equal(child?.state, 'requires_action');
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
      await vscode.commands.executeCommand('sunbeam.openChat', a);
      assert.ok(api.chat.isOpen(a));
      const element = (id: string): SessionsElement => provider().sessionElement(id);

      await api.sessionsPanel.treeView.reveal(element(b), { select: true });
      await waitFor(() => api.selection.sessionId === b, 3000, 'select b');
      assert.equal(api.chat.isOpen(b), false, 'selecting never opens a chat tab');

      reveals.length = 0;
      await api.sessionsPanel.treeView.reveal(element(a), { select: true });
      await waitFor(() => reveals.some(([id]) => id === a), 3000, 'reveal a');
      assert.deepEqual(reveals.at(-1), [a, true], 'revealed with preserveFocus');

      // #98: a single click opens the chat and keeps the focus; a double click moves the focus into it.
      await vscode.commands.executeCommand('sunbeam.internal.click', b);
      assert.equal(api.chat.isOpen(b), true, 'single click opens the chat');
      reveals.length = 0;
      await vscode.commands.executeCommand('sunbeam.internal.click', b);
      assert.deepEqual(reveals.at(-1), [b, false], 'double click focuses the chat');
      await new Promise((r) => setTimeout(r, 600));
      reveals.length = 0;
      await vscode.commands.executeCommand('sunbeam.internal.click', b);
      assert.deepEqual(reveals.at(-1), [b, true], 'a later single click reveals it, focus kept');
    } finally {
      api.chat.reveal = original;
    }
  });

  test('manual order (#98): new sessions last, running keeps the place, drag and drop, reload, groups', async () => {
    const a = await startViaNewSession('mock-panel', 'Order A');
    const b = await startViaNewSession('mock-panel', 'Order B');
    const c = await startViaNewSession('mock-panel', 'Order C');
    const ids = (parent?: SessionsElement) => {
      api.store.flush();
      return provider()
        .getChildren(parent)
        .map(idOf)
        .filter((id) => id === a || id === b || id === c);
    };
    assert.deepEqual(ids(), [a, b, c], 'new sessions go to the end');
    await api.sessions.prompt(c, 'go');
    assert.deepEqual(ids(), [a, b, c], 'a session that ran keeps its place');

    const token = new vscode.CancellationTokenSource().token;
    const drop = async (moving: string, target: SessionsElement | undefined) => {
      const data = new vscode.DataTransfer();
      await api.sessionsPanel.dragAndDrop.handleDrag?.(
        [provider().sessionElement(moving)],
        data,
        token,
      );
      await api.sessionsPanel.dragAndDrop.handleDrop?.(target, data, token);
    };
    await drop(c, provider().sessionElement(a));
    assert.deepEqual(ids(), [c, a, b], 'dragged up: before the target');
    await drop(c, provider().sessionElement(a));
    assert.deepEqual(ids(), [a, c, b], 'dragged down: after the target');
    await drop(a, undefined);
    assert.deepEqual(ids(), [c, b, a], 'empty space: to the end');

    provider().setOrder([]);
    assert.deepEqual(ids(), [a, b, c], 'without an order: creation order');
    api.sessionsPanel.restoreViewState();
    assert.deepEqual(ids(), [c, b, a], 'the order survives a reload');

    // Grouped by custom group: dropping on a row of another group moves the session into that group.
    api.sessions.setGroup(a, 'Drag Group');
    await vscode.commands.executeCommand('sunbeam.groupBy.custom');
    try {
      const group = () =>
        provider()
          .getChildren()
          .find((e) => e.type === 'group' && e.key === 'custom:Drag Group');
      await drop(b, provider().sessionElement(a));
      assert.equal(api.store.getSession(b)?.record.group, 'Drag Group', 'moved into the group');
      assert.deepEqual(ids(group()), [a, b], 'dragged down: after the target');
      // A group header: to the end of that group.
      await drop(a, group());
      assert.deepEqual(ids(group()), [b, a], 'header: to the end of the group');
    } finally {
      api.sessions.setGroup(a, undefined);
      api.sessions.setGroup(b, undefined);
      await vscode.commands.executeCommand('sunbeam.groupBy.none');
    }
    for (const id of [a, b, c]) await api.sessions.close(id);
  });

  test('rename and archive update the row; close disconnects', async () => {
    const id = await startViaNewSession('mock-panel');
    prompter.inputValue = 'Renamed';
    await vscode.commands.executeCommand('sunbeam.renameSession', id);
    api.store.flush();
    assert.equal(sessionItem(id).label, 'Renamed');

    prompter.inputValue = '';
    await vscode.commands.executeCommand('sunbeam.renameSession', id);
    api.store.flush();
    assert.notEqual(sessionItem(id).label, 'Renamed', 'empty rename restores the agent title');

    await vscode.commands.executeCommand('sunbeam.archiveSession', id);
    api.store.flush();
    assert.ok(
      !provider()
        .getChildren()
        .some((e) => idOf(e) === id),
      'archived rows hidden',
    );
    await vscode.commands.executeCommand('sunbeam.showArchived');
    assert.ok(
      provider()
        .getChildren()
        .some((e) => idOf(e) === id),
      'shown with Show Archived',
    );
    await vscode.commands.executeCommand('sunbeam.hideArchived');

    api.store.flush();
    assert.equal(api.store.get(id)?.state, 'unknown', 'archiving closed the session');
    assert.equal(iconId(sessionItem(id)), 'archive');
    await vscode.commands.executeCommand('sunbeam.unarchiveSession', id);
    await vscode.commands.executeCommand('sunbeam.closeSession', id);
    api.store.flush();
    assert.equal(api.store.get(id)?.state, 'unknown');
    assert.equal(iconId(sessionItem(id)), 'debug-disconnect');
  });

  test('delete asks for confirmation and removes the session', async () => {
    const id = await startViaNewSession('mock-panel');
    prompter.confirmAnswer = false;
    await vscode.commands.executeCommand('sunbeam.deleteSession', id);
    assert.ok(api.store.get(id), 'declined: kept');
    prompter.confirmAnswer = true;
    await vscode.commands.executeCommand('sunbeam.deleteSession', id);
    assert.equal(api.store.get(id), undefined, 'deleted');
  });
});
