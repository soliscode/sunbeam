/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { type RenderedMcpManager } from '../../src/chat/webview/mcpManagerProtocol';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../../../../test/support/fakes';
import { followSignIn, MockOAuthMcp } from '../support/mockOAuthMcp';

const EXTENSION_ID = 'soliscode.sunbeam';
const CLIENT_ID = '1234.5678';

suite('MCP sign-in in Manage MCP Servers (integration, #388)', function () {
  this.timeout(60_000);
  let api: SunbeamApi;
  let mock: MockOAuthMcp;
  const manager = () => api.mcpManager;
  const until = async (check: (r: RenderedMcpManager) => boolean, what: string) => {
    await waitFor(
      () => {
        const r = manager().rendered();
        return r !== undefined && check(r);
      },
      15_000,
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
  const row = (r: RenderedMcpManager, name: string) =>
    r.servers.find((s) => s.scope === 'managed' && s.name === name);
  const clearManaged = async () => {
    for (let round = 0; round < 5; round++) {
      for (const name of Object.keys(api.managedMcpServers.all()))
        await api.managedMcpServers.remove(name);
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (!Object.keys(api.managedMcpServers.all()).length) return;
    }
  };

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    mock = new MockOAuthMcp({ clientId: CLIENT_ID });
    await mock.start();
    api.mcpSignIn.testHooks = { openBrowser: followSignIn, port: 0 };
    await clearManaged();
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => !manager().isOpen(), 5_000, 'panel closed');
    await api.mcpSignIn.tokens.signOut({ url: mock.mcpUrl, clientId: CLIENT_ID, scopes: [] });
    api.mcpSignIn.testHooks = {};
    await clearManaged();
    await mock.stop();
  });

  test('the form saves a Client ID with Slack scopes prefilled; only http shows the sign-in fields', async () => {
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    await until(() => true, 'panel rendered');
    click('button[data-action="add-custom"]');
    await until((x) => x.editing === '+new', 'form open');
    const form = '[data-form="+new"]';
    type(`${form} input[name="name"]`, 'slack');
    type(`${form} select[name="transport"]`, 'http');
    type(`${form} input[name="url"]`, 'https://mcp.slack.com/mcp');
    type(`${form} input[name="clientId"]`, ' 999.111 ');
    click(`${form} button[data-action="save"]`);
    const r = await until((x) => x.editing === '' && !!row(x, 'slack'), 'saved');
    assert.deepEqual(api.managedMcpServers.all()['slack'], {
      type: 'http',
      url: 'https://mcp.slack.com/mcp',
      headers: {},
      oauth: {
        clientId: '999.111',
        scopes: [
          'channels:history',
          'groups:history',
          'mpim:history',
          'im:history',
          'chat:write',
          'users:read',
          'channels:read',
        ],
      },
    });
    assert.equal(row(r, 'slack')?.signIn, 'needs-sign-in');
    assert.deepEqual(r.untitledButtons, []);
    await api.managedMcpServers.remove('slack');
  });

  test('Sign In runs the browser sign-in; the row turns signed in; Sign Out turns it back', async () => {
    await api.managedMcpServers.set('mock', {
      type: 'http',
      url: mock.mcpUrl,
      oauth: { clientId: CLIENT_ID, scopes: ['chat:write'] },
    });
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    let r = await until((x) => row(x, 'mock')?.signIn === 'needs-sign-in', 'needs sign-in');
    assert.ok(row(r, 'mock')?.actions.includes('sign-in'));
    click('[data-server="managed:mock"] button[data-action="sign-in"]');
    r = await until((x) => row(x, 'mock')?.signIn === 'signed-in', 'signed in');
    assert.ok(row(r, 'mock')?.actions.includes('sign-out'));
    assert.ok(mock.log.includes('POST /token authorization_code'));
    const server = { url: mock.mcpUrl, clientId: CLIENT_ID, scopes: ['chat:write'] };
    assert.equal(await api.mcpSignIn.tokens.state(server), 'signed-in');
    // Changing the scopes needs a new sign-in.
    await api.managedMcpServers.set('mock', {
      type: 'http',
      url: mock.mcpUrl,
      oauth: { clientId: CLIENT_ID, scopes: ['chat:write', 'users:read'] },
    });
    await until((x) => row(x, 'mock')?.signIn === 'needs-sign-in', 'scopes changed');
    await api.managedMcpServers.set('mock', {
      type: 'http',
      url: mock.mcpUrl,
      oauth: { clientId: CLIENT_ID, scopes: ['chat:write'] },
    });
    await until((x) => row(x, 'mock')?.signIn === 'signed-in', 'scopes back');
    click('[data-server="managed:mock"] button[data-action="sign-out"]');
    await until((x) => row(x, 'mock')?.signIn === 'needs-sign-in', 'signed out');
    assert.equal(await api.mcpSignIn.tokens.state(server), 'needs-sign-in');
    await api.managedMcpServers.remove('mock');
  });

  test('#388 review: hidden sign-in fields do not block saving; scopes are prefilled only with a Client ID', async () => {
    await api.managedMcpServers.set('switch', {
      type: 'http',
      url: 'https://mcp.slack.com/mcp',
      oauth: { clientId: CLIENT_ID, scopes: ['chat:write'] },
    });
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    await until((x) => !!row(x, 'switch'), 'row shown');
    click('[data-server="managed:switch"] button[data-action="edit"]');
    await until((x) => x.editing === 'managed:switch', 'form open');
    const form = '[data-form="managed:switch"]';
    type(`${form} select[name="transport"]`, 'sse');
    click(`${form} button[data-action="save"]`);
    await until((x) => x.editing === '' && !row(x, 'switch')?.signIn, 'saved as sse');
    assert.deepEqual(api.managedMcpServers.all()['switch'], {
      type: 'sse',
      url: 'https://mcp.slack.com/mcp',
      headers: {},
    });
    // A Slack URL with a static header and no Client ID: no scopes appear, so the form saves.
    click('button[data-action="add-custom"]');
    await until((x) => x.editing === '+new', 'new form open');
    const add = '[data-form="+new"]';
    type(`${add} input[name="name"]`, 'static');
    type(`${add} select[name="transport"]`, 'http');
    type(`${add} input[name="url"]`, 'https://mcp.slack.com/mcp');
    click(`${add} button[data-action="save"]`);
    await until((x) => x.editing === '' && !!row(x, 'static'), 'saved without sign-in');
    assert.equal(JSON.stringify(api.managedMcpServers.all()['static']).includes('oauth'), false);
    await api.managedMcpServers.remove('switch');
    await api.managedMcpServers.remove('static');
  });

  test('#388 second review: a URL with ${cwd} has no sign-in row (each session fills it in itself)', async () => {
    await api.managedMcpServers.set('folderUrl', {
      type: 'http',
      url: 'https://mcp.example.com/${cwd}/mcp',
      oauth: { clientId: CLIENT_ID, scopes: [] },
    });
    await vscode.commands.executeCommand('sunbeam.manageMcpServers');
    const r = await until((x) => !!row(x, 'folderUrl'), 'row shown');
    assert.equal(row(r, 'folderUrl')?.signIn, '');
    assert.equal(row(r, 'folderUrl')?.actions.includes('sign-in'), false);
    await api.managedMcpServers.remove('folderUrl');
  });

  test('#388 review: a harness server that signs in has Sign In and Sign Out too', async () => {
    const config = vscode.workspace.getConfiguration('sunbeam');
    await config.update(
      'harnesses',
      [
        {
          id: 'codex',
          mcpServers: {
            harnessMock: {
              type: 'http',
              url: mock.mcpUrl,
              oauth: { clientId: CLIENT_ID, scopes: [] },
            },
          },
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    try {
      await vscode.commands.executeCommand('sunbeam.manageMcpServers');
      const signInOf = (x: RenderedMcpManager) => {
        const hv = x.harnesses.find((h) => h.names.includes('harnessMock'));
        return hv?.signIns[hv.names.indexOf('harnessMock')];
      };
      await until((x) => signInOf(x) === 'needs-sign-in', 'harness row needs sign-in');
      const button = (action: string) =>
        `[data-harness="codex"] .readonly-server[data-name="harnessMock"] button[data-action="${action}"]`;
      click(button('sign-in'));
      await until((x) => signInOf(x) === 'signed-in', 'harness row signed in');
      click(button('sign-out'));
      await until((x) => signInOf(x) === 'needs-sign-in', 'harness row signed out');
    } finally {
      await config.update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    }
  });
});
