import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type SolisCodeApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.soliscode-ai-coder';
const TOGGLE = '[data-action="toggle-tool-calls"]';

suite('Chat view, hidden tool calls (integration, #81)', function () {
  this.timeout(60_000);
  let api: SolisCodeApi;
  let workspace: string;
  let sessionId: string;
  const config = () => vscode.workspace.getConfiguration('soliscodeAiCoder');
  const showToolCalls = () => config().get<boolean>('chat.showToolCalls');
  const rendered = () => api.chat.rendered(sessionId);
  const items = () => rendered()?.items ?? [];
  const tool = (title: string) => items().find((i) => i.kind === 'tool' && i.text.includes(title));
  const groups = () => rendered()?.toolGroups ?? [];

  async function click(selector: string): Promise<void> {
    await waitFor(() => rendered() !== undefined, 10_000, 'chat rendered');
    api.chat.testClick(sessionId, selector);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SolisCodeApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    api.setInteractionBroker(undefined);
    const launch = mockLaunch('chat-tool-groups');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-tool-groups',
          displayName: 'Mock tool groups',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-tool-groups'), 5000, 'tool-groups harness');
    sessionId = (await api.sessions.startSession('mock-tool-groups', workspace)).id;
    api.chat.open(sessionId);
    await waitFor(() => rendered()?.composerEnabled === true, 10_000, 'composer ready');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('chat.showToolCalls', undefined, vscode.ConfigurationTarget.Global);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('shown by default: cards, no group lines; the toggle says so', async () => {
    assert.equal(showToolCalls(), true, 'default');
    api.chat.testInput(sessionId, 'run the tools');
    await click('.send');
    await waitFor(() => items().some((i) => i.kind === 'permission'), 10_000, 'permission card');
    assert.equal(tool('Read alpha.txt')?.hidden, false);
    assert.equal(tool('--mode production')?.hidden, false);
    assert.deepEqual(groups(), []);
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: true,
      title: 'Hide tool calls',
      icon: 'eye',
    });
  });

  test('the toggle hides them: one line with the running tool, cut to fit', async () => {
    await click(TOGGLE);
    await waitFor(() => showToolCalls() === false, 5000, 'setting turned off');
    await waitFor(() => rendered()?.toolToggle?.pressed === false, 5000, 'toggle state');
    assert.deepEqual(rendered()?.toolToggle, {
      pressed: false,
      title: 'Show tool calls',
      icon: 'eye-closed',
    });
    assert.equal(tool('Read alpha.txt')?.hidden, true);
    assert.equal(tool('--mode production')?.hidden, true);
    const [line] = groups();
    assert.ok(line, 'a group line');
    assert.equal(groups().length, 1);
    assert.equal(line.running, true);
    assert.match(line.text, /^npm run build -- --mode production/, 'the running tool');
    assert.equal(line.oneLine, true, 'one line');
    assert.equal(line.truncated, true, 'cut to fit');
    assert.equal(line.before, tool('Read alpha.txt')?.id, 'placed before the run');
  });

  test('each run ends as a count; failures are counted and their cards stay', async () => {
    await click('[data-kind="permission"] [data-option="allow"]');
    await waitFor(() => !!tool('Read zeta.txt'), 10_000, 'turn finished');
    await waitFor(() => groups().every((g) => !g.running), 5000, 'nothing running');
    assert.deepEqual(
      groups().map((g) => g.text),
      ['2 tool calls', '4 tool calls, 1 failure', '1 tool call'],
    );
    assert.equal(tool('Grep gamma')?.hidden, false, 'the failed card stays');
    for (const title of ['Read beta.txt', 'Read delta.txt', 'Read epsilon.txt', 'Read zeta.txt'])
      assert.equal(tool(title)?.hidden, true, title);
  });

  test('turned on in Settings: every card is back and the toggle follows', async () => {
    await config().update('chat.showToolCalls', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => groups().length === 0, 5000, 'group lines gone');
    assert.ok(
      items()
        .filter((i) => i.kind === 'tool')
        .every((i) => i.hidden === false),
    );
    assert.equal(rendered()?.toolToggle?.pressed, true);
  });
});
