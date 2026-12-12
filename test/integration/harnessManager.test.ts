import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { type RenderedManager } from '../../src/chat/webview/harnessManagerProtocol';
import { type RegistryDocument } from '../../src/harness/types';
import { waitFor } from '../support/fakes';
import { FormDriver } from '../support/newSessionForm';
import { ScriptedPrompter } from '../support/prompter';

const EXTENSION_ID = 'soliscode.sunbeam';

/** A small registry (shapes from the live one, 2026-12-11): every group of the browser has a row. */
const REGISTRY: RegistryDocument = {
  agents: [
    { id: 'codex-acp', name: 'Codex', distribution: { npx: { package: 'codex-acp@1' } } },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      version: '1.0.0',
      distribution: { npx: { package: '@google/gemini-cli@1', args: ['--acp'] } },
    },
    { id: 'zed-thing', name: 'Zed Thing', distribution: { uvx: { package: 'zed-thing' } } },
    {
      id: 'kimi',
      name: 'Kimi CLI',
      description: 'Archived by Moonshot AI. Use Kimi Code instead',
      distribution: { uvx: { package: 'kimi' } },
    },
    {
      id: 'nowhere',
      name: 'Nowhere',
      distribution: {
        binary: { 'plan9-mips': { archive: 'https://x.invalid/n.zip', cmd: './n' } },
      },
    },
  ],
};

/**
 * #160: Manage Harnesses — the registry browser (groups, Added state, unavailable agents), adding an agent
 * (appears in an open New Session form at once), disable/enable, the edit form (masked env values, validation),
 * Remove with confirmation, a custom harness, the New Session gear and the start guard for disabled harnesses.
 */
suite('Manage Harnesses (integration, #160)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  const prompter = new ScriptedPrompter();
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const userList = () => config().inspect<unknown[]>('harnesses')?.globalValue;
  const manager = () => api.harnessManager;
  const until = async (check: (r: RenderedManager) => boolean, what: string) => {
    await waitFor(
      () => {
        const r = manager().rendered();
        return !!r && check(r);
      },
      10_000,
      what,
    );
    return manager().rendered()!;
  };
  const click = (selector: string) => {
    manager().test({ type: 'testClick', selector });
  };
  const type = (selector: string, value: string) => {
    manager().test({ type: 'testInput', selector, value });
  };
  const agentState = (r: RenderedManager, id: string) =>
    r.agents.find((a) => a.agentId === id)?.state;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    api.setPrompter(prompter);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    api.registry.useRegistryForTests(REGISTRY);
  });

  suiteTeardown(async () => {
    manager().dispose();
    api.sessionsPanel.newSessionForms.dispose();
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    api.registry.useRegistryForTests(undefined);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  setup(() => {
    prompter.reset();
  });

  test('the registry browser: groups, built-ins shown as added, unavailable agents cannot be added', async () => {
    await vscode.commands.executeCommand('sunbeam.manageHarnesses');
    const r = await until((x) => x.agents.length === REGISTRY.agents.length, 'registry rows');
    assert.deepEqual(
      r.agents.map((a) => [a.group, a.agentId, a.state]),
      [
        ['popular', 'gemini', 'add'],
        ['available', 'codex-acp', 'added'],
        ['available', 'zed-thing', 'add'],
        ['other', 'kimi', 'add'],
        ['other', 'nowhere', 'unavailable'],
      ],
    );
    assert.match(
      r.agents.find((a) => a.agentId === 'nowhere')!.note,
      /No Nowhere binary is published/,
    );
    assert.deepEqual(
      r.harnesses.slice(0, 2).map((h) => [h.id, h.source]),
      [
        ['claude-agent', 'Built-in'],
        ['codex', 'Built-in'],
      ],
    );
    assert.deepEqual(
      r.harnesses[0]!.actions,
      ['edit', 'disable'],
      'no Reset without a settings entry',
    );
    assert.deepEqual(r.untitledButtons, [], 'every button has a tooltip');
  });

  test('Add writes a registryId entry; an open New Session form offers it at once; Disable takes it out', async () => {
    const form = new FormDriver(api);
    await form.open();
    click('[data-agent="gemini"] button[data-action="add"]');
    await waitFor(
      () => JSON.stringify(userList()) === JSON.stringify([{ id: 'gemini', registryId: 'gemini' }]),
      10_000,
      'user setting written',
    );
    const r = await until((x) => agentState(x, 'gemini') === 'added', 'gemini added');
    const gemini = r.harnesses.find((h) => h.id === 'gemini');
    assert.ok(gemini);
    assert.equal(gemini.name, 'Gemini CLI');
    assert.equal(gemini.source, 'ACP Registry');
    assert.deepEqual(gemini.actions, ['edit', 'disable', 'remove']);
    assert.deepEqual(api.registry.get('gemini')?.launch?.args, [
      '--yes',
      '@google/gemini-cli@1',
      '--acp',
    ]);
    await form.until(
      (f) => f.fields.harness.choices.includes('gemini'),
      'New Session offers gemini',
    );

    click('[data-harness="gemini"] button[data-action="disable"]');
    await until((x) => !!x.harnesses.find((h) => h.id === 'gemini')?.disabled, 'gemini disabled');
    assert.deepEqual(userList(), [{ id: 'gemini', registryId: 'gemini', enabled: false }]);
    await form.until(
      (f) => !f.fields.harness.choices.includes('gemini'),
      'New Session leaves gemini out',
    );
    await assert.rejects(
      api.sessions.startSession('gemini', vscode.workspace.workspaceFolders![0]!.uri.fsPath),
      /Gemini CLI is disabled/,
    );
    click('[data-harness="gemini"] button[data-action="enable"]');
    await until(
      (x) => x.harnesses.find((h) => h.id === 'gemini')?.disabled === false,
      'gemini enabled',
    );
    assert.deepEqual(userList(), [{ id: 'gemini', registryId: 'gemini' }]);
    await form.until((f) => f.fields.harness.choices.includes('gemini'), 'offered again');
    api.sessionsPanel.newSessionForms.dispose();
  });

  test('the edit form: env values masked until revealed; saved to user settings', async () => {
    click('[data-harness="gemini"] button[data-action="edit"]');
    await until((x) => x.editing === 'gemini', 'form open');
    click('[data-form="gemini"] button[data-action="add-env"]');
    let r = await until((x) => x.envMasked.length === 1, 'env row');
    assert.deepEqual(r.envMasked, [true], 'masked');
    type('[data-form="gemini"] .env-name', 'GEMINI_API_KEY');
    type('[data-form="gemini"] .env-value', '${env:GEMINI_API_KEY}');
    click('[data-form="gemini"] button[data-action="reveal-env"]');
    await until((x) => x.envMasked[0] === false, 'revealed');
    type('[data-form="gemini"] textarea[name="presets"]', '{"no": "array"}');
    click('[data-form="gemini"] button[data-action="save"]');
    r = await until((x) => x.error.includes('Presets: expected a JSON array'), 'validation error');
    assert.equal(r.editing, 'gemini', 'the form stays open');
    type('[data-form="gemini"] textarea[name="presets"]', '');
    type('[data-form="gemini"] input[name="displayName"]', 'Gemini');
    click('[data-form="gemini"] button[data-action="save"]');
    await until(
      (x) => x.editing === '' && x.harnesses.some((h) => h.name === 'Gemini'),
      'saved and closed',
    );
    assert.deepEqual(userList(), [
      {
        id: 'gemini',
        registryId: 'gemini',
        displayName: 'Gemini',
        env: { GEMINI_API_KEY: '${env:GEMINI_API_KEY}' },
      },
    ]);
    assert.equal(api.registry.get('gemini')?.source, 'settings', 'a partial override');
  });

  test('a custom harness needs a command; Remove asks first', async () => {
    click('button[data-action="add-custom"]');
    await until((x) => x.editing === 'new', 'new form');
    type('[data-form="new"] input[name="id"]', 'mine');
    click('[data-form="new"] button[data-action="save"]');
    await until((x) => x.error === 'Enter the command to launch.', 'command required');
    type('[data-form="new"] input[name="command"]', 'mine-acp');
    type('[data-form="new"] textarea[name="args"]', '--acp\n--verbose');
    click('[data-form="new"] button[data-action="save"]');
    await until(
      (x) => x.editing === '' && x.harnesses.some((h) => h.id === 'mine'),
      'custom saved',
    );
    assert.deepEqual((userList() ?? []).at(-1), {
      id: 'mine',
      command: 'mine-acp',
      args: ['--acp', '--verbose'],
    });
    assert.equal(
      manager()
        .rendered()!
        .harnesses.find((h) => h.id === 'mine')?.source,
      'Custom',
    );

    prompter.confirmAnswer = false;
    click('[data-harness="mine"] button[data-action="remove"]');
    await waitFor(() => prompter.confirms.length === 1, 5_000, 'asked');
    assert.equal(prompter.confirms[0]!.message, 'Remove the harness "mine"?');
    assert.ok(
      (userList() ?? []).some((e) => (e as { id: string }).id === 'mine'),
      'kept when declined',
    );
    prompter.confirmAnswer = true;
    click('[data-harness="mine"] button[data-action="remove"]');
    await until((x) => !x.harnesses.some((h) => h.id === 'mine'), 'removed');
    assert.equal((userList() ?? []).length, 1);
  });

  test("the New Session form's gear opens the panel", async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !manager().isOpen(), 5_000, 'panel closed');
    const form = new FormDriver(api);
    await form.open();
    form.click('manageHarnesses');
    await waitFor(() => manager().isOpen(), 10_000, 'panel opened');
    api.sessionsPanel.newSessionForms.dispose();
  });
});
