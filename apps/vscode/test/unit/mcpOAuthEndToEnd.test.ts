/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runBridge } from '../../src/mcp/bridge/stdioBridge';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import { McpOAuthTokens, type TokenSecrets } from '../../src/mcp/oauth/McpOAuthTokens';
import { OAuthMcpHost } from '../../src/mcp/oauth/OAuthMcpHost';
import { type OAuthFetch } from '../../src/mcp/oauth/oauthClient';
import { signIn, SignInCancelledError } from '../../src/mcp/oauth/signIn';
import { type SignInMcpServer } from '@soliscode/sunbeam-core/mcp/resolveMcpServers';
import { MemoryLogger } from '../../../../test/support/fakes';
import { followSignIn, MockOAuthMcp } from '../support/mockOAuthMcp';

const CLIENT_ID = '1234.5678';

function secrets(): TokenSecrets & { values: () => string[] } {
  const kv = new Map<string, string>();
  return {
    values: () => [...kv.values()],
    get: (k) => Promise.resolve(kv.get(k)),
    store: (k, v) => {
      kv.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      kv.delete(k);
      return Promise.resolve();
    },
  };
}

const fetchFn: OAuthFetch = (url, init) => fetch(url, init);

function connection(mcp: { http?: boolean; stdio?: boolean }) {
  const listeners = new Set<() => void>();
  return {
    capabilities: { mcp: { http: false, stdio: false, sse: false, acp: false, ...mcp } },
    isConnected: true,
    onDisconnected: (l: () => void) => {
      listeners.add(l);
      return { dispose: () => listeners.delete(l) };
    },
    disconnect: () => {
      for (const l of [...listeners]) l();
    },
  };
}

/** One JSON-RPC request to an http spec (the agent's side). */
async function rpc(
  spec: { url: string; headers: Record<string, string> },
  method: string,
  session?: string,
) {
  const res = await fetch(spec.url, {
    method: 'POST',
    headers: {
      ...spec.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }),
  });
  return {
    status: res.status,
    session: res.headers.get('mcp-session-id') ?? undefined,
    body: (await res.json()) as {
      result?: { serverInfo?: { name: string }; tools?: { name: string }[] };
      error?: { message: string };
    },
  };
}

suite('MCP OAuth sign-in (#388): end to end against a mock OAuth MCP server', function () {
  this.timeout(10_000);
  let mock: MockOAuthMcp;
  let loopback: LoopbackMcpServer;
  let store: ReturnType<typeof secrets>;
  let tokens: McpOAuthTokens;
  let server: SignInMcpServer;
  let needs: [string, string][];
  let host: OAuthMcpHost;

  setup(async () => {
    mock = new MockOAuthMcp({ clientId: CLIENT_ID });
    await mock.start();
    loopback = new LoopbackMcpServer(new MemoryLogger());
    store = secrets();
    tokens = new McpOAuthTokens(store, fetchFn);
    server = {
      name: 'mock',
      url: mock.mcpUrl,
      clientId: CLIENT_ID,
      scopes: ['chat:write', 'channels:history'],
    };
    needs = [];
    host = new OAuthMcpHost({
      tokens,
      loopback,
      bridge: { command: 'unused', args: [], env: {} },
      onNeedsSignIn: (_s, reason, when) => needs.push([reason, when]),
      logger: new MemoryLogger(),
    });
  });

  teardown(async () => {
    await loopback.dispose();
    await mock.stop();
  });

  const signInNow = () =>
    signIn(
      server,
      { tokens, fetchFn, openBrowser: followSignIn, port: 0 },
      new AbortController().signal,
    );

  test('sign in, then an http agent uses the server through the relay; tokens stay in Sunbeam', async () => {
    assert.deepEqual(await signInNow(), { scopes: ['chat:write', 'channels:history'] });
    assert.deepEqual(mock.log.slice(0, 5), [
      'POST /mcp initialize',
      'GET /.well-known/oauth-protected-resource',
      'GET /.well-known/oauth-authorization-server',
      'GET /authorize',
      'POST /token authorization_code',
    ]);
    const { sent, skipped } = await host.attach(connection({ http: true }), [server]);
    assert.deepEqual(skipped, []);
    const spec = sent[0];
    assert.ok(spec?.transport === 'http');
    const init = await rpc(spec, 'initialize');
    assert.equal(init.status, 200);
    assert.equal(init.body.result?.serverInfo?.name, 'Mock OAuth MCP');
    assert.equal(init.session, 'mock-session');
    const tools = await rpc(spec, 'tools/list', init.session);
    assert.deepEqual(
      tools.body.result?.tools?.map((t) => t.name),
      ['echo'],
    );
    // The agent only ever had the route's token; the server only ever got the access token.
    const routeToken = spec.headers['Authorization']?.slice('Bearer '.length) ?? '';
    assert.ok(routeToken);
    assert.ok(!mock.bearers.some((b) => b.includes(routeToken)));
    assert.ok(mock.bearers.slice(-2).every((b) => b.startsWith('Bearer mock-at-')));
    assert.deepEqual(needs, []);
  });

  test('a stdio-only agent reaches it through the bridge', async () => {
    await signInNow();
    const { sent } = await host.attach(connection({ stdio: true }), [server]);
    const spec = sent[0];
    assert.ok(spec?.transport === 'stdio');
    const input = new PassThrough();
    const out: string[] = [];
    const done = runBridge({
      url: spec.env['SUNBEAM_MCP_URL'] ?? '',
      token: spec.env['SUNBEAM_MCP_TOKEN'] ?? '',
      input,
      write: (l) => out.push(l),
    });
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
    await new Promise((r) => setTimeout(r, 100));
    input.end('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
    await done;
    assert.match(out[0] ?? '', /Mock OAuth MCP/);
    assert.match(out[1] ?? '', /"echo"/);
  });

  test('short-lived and revoked tokens are refreshed behind the agent', async () => {
    mock.expiresIn = 30; // within the refresh margin: every use refreshes first
    await signInNow();
    const { sent } = await host.attach(connection({ http: true }), [server]);
    const spec = sent[0];
    assert.ok(spec?.transport === 'http');
    assert.equal((await rpc(spec, 'tools/list')).status, 200);
    assert.ok(mock.log.includes('POST /token refresh_token'));
    mock.expiresIn = 3600;
    assert.equal((await rpc(spec, 'tools/list')).status, 200);
    const refreshes = mock.log.filter((l) => l === 'POST /token refresh_token').length;
    mock.revokeAccessTokens();
    assert.equal((await rpc(spec, 'tools/list')).status, 200, 'retried after a refresh');
    assert.equal(mock.log.filter((l) => l === 'POST /token refresh_token').length, refreshes + 1);
  });

  test('a refused refresh: the agent gets a sign-in error, the user one notice; signing in again resumes it', async () => {
    await signInNow();
    const { sent } = await host.attach(connection({ http: true }), [server]);
    const spec = sent[0];
    assert.ok(spec?.transport === 'http');
    mock.revokeAccessTokens();
    mock.refuseRefresh = true;
    const refused = await rpc(spec, 'tools/list');
    assert.equal(refused.status, 401);
    assert.match(refused.body.error?.message ?? '', /"mock" needs a sign-in \(sign-in expired\)/);
    await rpc(spec, 'tools/list');
    assert.deepEqual(needs, [['sign-in expired', 'session']]);
    assert.equal(await tokens.state(server), 'needs-sign-in');
    // A new session now starts without it, and says so.
    const later = await host.attach(connection({ http: true }), [server]);
    assert.deepEqual(later, { sent: [], skipped: [{ name: 'mock', reason: 'sign-in expired' }] });
    mock.refuseRefresh = false;
    await signInNow();
    assert.equal((await rpc(spec, 'tools/list')).status, 200, 'the running session works again');
  });

  test("declined in the browser; the server refuses the app (Slack's 'not enabled')", async () => {
    mock.deny = true;
    await assert.rejects(signInNow(), SignInCancelledError);
    assert.equal(await tokens.state(server), 'needs-sign-in');
    mock.deny = false;
    mock.refuseApp = true;
    const result = await signInNow();
    assert.match(result.warning ?? '', /refused the new sign-in \(HTTP 400\): App is not enabled/);
  });

  test('sign out forgets the tokens; changed scopes need a new sign-in', async () => {
    await signInNow();
    assert.equal(await tokens.state({ ...server, scopes: ['chat:write'] }), 'needs-sign-in');
    await tokens.signOut(server);
    assert.deepEqual(store.values(), []);
    assert.equal(await tokens.state(server), 'needs-sign-in');
  });
});
