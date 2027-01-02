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
import { type OAuthServerInfo } from '../../src/mcp/oauth/oauthClient';
import { type RelayFetch } from '../../src/mcp/oauth/oauthRelay';
import {
  resolveMcpServers,
  type ResolveMcpDeps,
} from '@soliscode/sunbeam-core/mcp/resolveMcpServers';
import { MemoryLogger } from '../../../../test/support/fakes';

const SLACK = {
  name: 'slack',
  url: 'https://mcp.example.com/mcp',
  clientId: 'c',
  scopes: ['chat:write'],
};
const INFO: OAuthServerInfo = {
  resource: 'https://mcp.example.com',
  issuer: 'https://auth.example.com',
  authorizationEndpoint: 'https://auth.example.com/a',
  tokenEndpoint: 'https://auth.example.com/t',
};

function secrets(): TokenSecrets {
  const kv = new Map<string, string>();
  return {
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

/** A connection fake: transports, and a disconnect to fire. */
function connection(mcp: { http?: boolean; stdio?: boolean }, connected = true) {
  const listeners = new Set<() => void>();
  return {
    capabilities: { mcp: { http: false, stdio: false, sse: false, acp: false, ...mcp } },
    isConnected: connected,
    onDisconnected: (l: () => void) => {
      listeners.add(l);
      return { dispose: () => listeners.delete(l) };
    },
    disconnect: () => {
      for (const l of [...listeners]) l();
    },
  };
}

/** The remote MCP server: a JSON answer with a session id, and the requests it got. */
function remote() {
  const seen: Request[] = [];
  const fetchFn: RelayFetch = (req) => {
    seen.push(req);
    return Promise.resolve(
      new Response('{"jsonrpc":"2.0","id":7,"result":{"tools":[]}}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'remote-session' },
      }),
    );
  };
  return { fetchFn, seen };
}

async function setup(signedIn: boolean) {
  const tokens = new McpOAuthTokens(secrets(), () => Promise.reject(new Error('no network')));
  if (signedIn) await tokens.save(SLACK, INFO, { accessToken: 'at', scopes: ['chat:write'] });
  const loopback = new LoopbackMcpServer(new MemoryLogger());
  const needs: [string, string, string][] = [];
  const up = remote();
  const host = new OAuthMcpHost({
    tokens,
    loopback,
    bridge: {
      command: '/vscode/node',
      args: ['/ext/dist/mcpBridge.js'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
    onNeedsSignIn: (s, r, when) => needs.push([s.name, r, when]),
    logger: new MemoryLogger(),
    fetchFn: up.fetchFn,
  });
  return { tokens, loopback, needs, host, up };
}

suite('MCP OAuth sign-in (#388): session setup', () => {
  test('resolution puts sign-in servers aside, templates filled in; others stay as they are', async () => {
    const d: ResolveMcpDeps = {
      readFile: () => Promise.resolve(undefined),
      isExecutable: () => Promise.resolve(false),
      warn: () => undefined,
      note: () => undefined,
      realpath: (f) => Promise.resolve(f),
      approveMcpJson: () => Promise.resolve(true),
    };
    const resolved = await resolveMcpServers(
      {
        harnessId: 'codex',
        harnessServers: undefined,
        readMcpJson: false,
        globalServers: {
          slack: {
            url: 'https://${env:HOST}/mcp',
            oauth: { clientId: 'c', scopes: ['chat:write'] },
          },
          plain: { url: 'https://example.com/mcp' },
        },
        cwd: '/w',
        vars: {
          userHome: '/h',
          workspaceFolder: '/w',
          cwd: '/w',
          env: { HOST: 'mcp.example.com' },
        },
        platform: 'linux',
      },
      d,
    );
    assert.deepEqual(resolved.signIn, [SLACK]);
    assert.deepEqual(
      resolved.servers.map((s) => s.name),
      ['plain'],
    );
    assert.equal(resolved.sources?.['slack'], 'settings');
    const none = await resolveMcpServers(
      {
        harnessId: 'codex',
        harnessServers: undefined,
        readMcpJson: false,
        globalServers: { plain: { url: 'https://example.com/mcp' } },
        cwd: '/w',
        vars: { userHome: '/h', workspaceFolder: '/w', cwd: '/w', env: {} },
        platform: 'linux',
      },
      d,
    );
    assert.equal('signIn' in none, false);
  });

  test('not signed in: left out with the reason, announced at start; nothing registered', async () => {
    const { host, needs, loopback } = await setup(false);
    try {
      const c = connection({ http: true });
      const r = await host.attach(c, [SLACK]);
      assert.deepEqual(r, { sent: [], skipped: [{ name: 'slack', reason: 'needs sign-in' }] });
      assert.deepEqual(needs, [['slack', 'needs sign-in', 'start']]);
      const changed = await host.attach(c, [{ ...SLACK, scopes: ['other'] }]);
      assert.deepEqual(changed.skipped, [{ name: 'slack', reason: 'needs sign-in' }]);
    } finally {
      await loopback.dispose();
    }
  });

  test('signed in, http agent: a relay route with its own token; it ends with the connection', async () => {
    const { host, loopback, up, needs } = await setup(true);
    try {
      const c = connection({ http: true, stdio: true });
      const r = await host.attach(c, [SLACK]);
      assert.deepEqual(r.skipped, []);
      const spec = r.sent[0];
      assert.ok(spec?.transport === 'http');
      assert.match(spec.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f-]{36}$/);
      const auth = spec.headers['Authorization'] ?? '';
      assert.match(auth, /^Bearer [A-Za-z0-9_-]{43}$/);
      assert.notEqual(auth, 'Bearer at', 'never the access token');
      const call = () =>
        fetch(spec.url, {
          method: 'POST',
          headers: {
            authorization: auth,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: '{"jsonrpc":"2.0","id":7,"method":"tools/list"}',
        });
      const res = await call();
      assert.equal(res.status, 200);
      assert.equal(up.seen.at(0)?.headers.get('authorization'), 'Bearer at');
      c.disconnect();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal((await call()).status, 404, 'the route ended with the connection');
      assert.deepEqual(needs, []);
    } finally {
      await loopback.dispose();
    }
  });

  test('signed in, stdio-only agent: the bridge reaches the relay and keeps the remote MCP session', async () => {
    const { host, loopback, up } = await setup(true);
    try {
      const r = await host.attach(connection({ stdio: true }), [SLACK]);
      const spec = r.sent[0];
      assert.ok(spec?.transport === 'stdio');
      assert.equal(spec.command, '/vscode/node');
      assert.deepEqual(spec.args, ['/ext/dist/mcpBridge.js']);
      assert.equal(spec.env['ELECTRON_RUN_AS_NODE'], '1');
      const url = spec.env['SUNBEAM_MCP_URL'] ?? '';
      const token = spec.env['SUNBEAM_MCP_TOKEN'] ?? '';
      const input = new PassThrough();
      const out: string[] = [];
      const done = runBridge({ url, token, input, write: (l) => out.push(l) });
      input.write('{"jsonrpc":"2.0","id":7,"method":"initialize","params":{}}\n');
      await new Promise((r) => setTimeout(r, 50));
      input.end('{"jsonrpc":"2.0","id":8,"method":"tools/list"}\n');
      await done;
      assert.equal(out.length, 2);
      assert.equal(up.seen.at(0)?.headers.get('mcp-session-id'), null);
      assert.equal(up.seen.at(1)?.headers.get('mcp-session-id'), 'remote-session');
      assert.equal(up.seen.at(1)?.headers.get('authorization'), 'Bearer at');
    } finally {
      await loopback.dispose();
    }
  });

  test('the bridge gives a relay refusal (id null) the request id', async () => {
    const input = new PassThrough();
    const out: string[] = [];
    const done = runBridge({
      url: 'http://127.0.0.1:1/mcp/x',
      token: 't',
      input,
      write: (l) => out.push(l),
      fetch: () =>
        Promise.resolve(
          new Response(
            '{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"needs a sign-in"}}',
            {
              status: 401,
              headers: { 'content-type': 'application/json' },
            },
          ),
        ),
    });
    input.end(
      '{"jsonrpc":"2.0","id":3,"method":"tools/list"}\n{"jsonrpc":"2.0","method":"notifications/x"}\n',
    );
    await done;
    assert.deepEqual(
      out.map((l) => JSON.parse(l) as { id: unknown }).map((m) => m.id),
      [3, null],
    );
  });

  test('no http or stdio transport; the agent gone while registering', async () => {
    const { host, loopback, up } = await setup(true);
    try {
      const none = await host.attach(connection({}), [SLACK]);
      assert.deepEqual(none.skipped, [
        { name: 'slack', reason: 'the agent supports neither HTTP nor stdio MCP servers' },
      ]);
      const gone = await host.attach(connection({ http: true }, false), [SLACK]);
      assert.deepEqual(gone, { sent: [], skipped: [] });
      assert.equal(up.seen.length, 0);
    } finally {
      await loopback.dispose();
    }
  });
});
