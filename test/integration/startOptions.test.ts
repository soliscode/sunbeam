import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SolisCodeApi } from '../../src/extension';
import { DEFAULTS_PRESET } from '../../src/views/newSessionPresentation';
import { ScriptedBroker, waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.soliscode-ai-coder';

suite('Session start options (#28, integration)', function () {
  this.timeout(60_000);
  let api: SolisCodeApi;
  let workspace: string;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('soliscodeAiCoder');
  const ids: string[] = [];

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SolisCodeApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    api.setInteractionBroker(new ScriptedBroker());
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    const launch = mockLaunch('start-v1');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-start',
          displayName: 'Mock Start',
          command: launch.command,
          args: launch.args,
          env: launch.env,
          startOptions: { configOptions: { fast: true } },
          presets: [
            {
              id: 'rc',
              label: 'Remote',
              configOptions: { model: 'sonnet' },
              meta: { claudeCode: { options: { settings: { remoteControlAtStartup: true } } } },
              startupCommands: [{ text: '/remote-control', rerunOnReconnect: true }],
            },
          ],
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(
      () => api.registry.get('mock-start')?.startPresets?.length === 1,
      5000,
      'harness with a preset',
    );
  });

  suiteTeardown(async () => {
    for (const id of ids) {
      if (api.store.getSession(id)?.connected) await api.sessions.close(id);
      api.store.removeSession(id);
    }
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('New Session → Start Options preset: config options, startup command, then the initial prompt', async () => {
    const form = new FormDriver(api);
    await form.open();
    const rendered = await form.set('harness', 'mock-start');
    assert.equal(rendered.fields.preset.visible, true, 'start options for a harness with presets');
    assert.deepEqual(rendered.fields.preset.choices, [DEFAULTS_PRESET, 'rc'], 'defaults first');
    await form.set('preset', 'rc');
    await form.set('folder', workspace);
    await form.set('prompt', 'after start');
    const created = api.store.getSession(await form.create());
    assert.ok(created, 'a session was created');
    ids.push(created.id);

    assert.equal(created.record.startPresetId, 'rc');
    const value = (id: string) =>
      api.store.getSession(created.id)?.configOptions.find((o) => o.id === id)?.currentValue;
    assert.equal(value('model'), 'sonnet', 'preset option');
    assert.equal(value('fast'), true, 'harness default');
    await waitFor(
      () => {
        const users = (api.store.get(created.id)?.transcript ?? []).flatMap((t) =>
          t.kind === 'message' && t.role === 'user' ? [t.text] : [],
        );
        return users.join('|') === '/remote-control|after start';
      },
      10_000,
      'startup command, then the initial prompt',
    );
  });
});
