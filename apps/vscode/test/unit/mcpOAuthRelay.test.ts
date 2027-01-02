/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import { McpOAuthTokens, type TokenSecrets } from '../../src/mcp/oauth/McpOAuthTokens';
import { type OAuthFetch, type OAuthServerInfo } from '../../src/mcp/oauth/oauthClient';
import { createOAuthRelay, type RelayFetch } from '../../src/mcp/oauth/oauthRelay';
import { MemoryLogger } from '../../../../test/support/fakes';

const MCP = 'https://mcp.example.com/mcp';
const SERVER = { url: MCP, clientId: 'c', scopes: [] };
const INFO: OAuthServerInfo = {
  resource: 'https://mcp.example.com',
  issuer: 'https://auth.example.com',
  authorizationEndpoint: 'https://auth.example.com/authorize',
  tokenEndpoint: 'https://auth.example.com/token',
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

/** A token endpoint that hands out `fresh-N` tokens, or refuses when `refuse` is set. */
function tokenEndpoint() {
  const state = { refreshes: 0, refuse: false };
  const fetchFn: OAuthFetch = () => {
    state.refreshes++;
    const body = state.refuse
      ? { ok: false, error: 'invalid_refresh_token' }
      : {
          access_token: `fresh-${state.refreshes}`,
          refresh_token: `r${state.refreshes}`,
          expires_in: 3600,
        };
    return Promise.resolve({
      status: 200,
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  };
  return { fetchFn, state };
}

/** The upstream MCP server: answers by the token it gets; records requests. */
function upstream(accept: (token: string) => boolean) {
  const seen: Request[] = [];
  const bodies: string[] = [];
  const fetchFn: RelayFetch = async (req) => {
    seen.push(req);
    bodies.push(await req.clone().text());
    const token = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '')?.[1] ?? '';
    if (!accept(token))
      return new Response('{"error":"invalid_token"}', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer resource_metadata="https://x/rm"' },
      });
    return new Response('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'mcp-session-id': 'sess-1',
        'content-encoding': 'gzip',
        'set-cookie': 'a=b',
      },
    });
  };
  return { fetchFn, seen, bodies };
}

async function setup(accessToken = 'at', expiresAt?: number) {
  const token = tokenEndpoint();
  const tokens = new McpOAuthTokens(secrets(), token.fetchFn);
  await tokens.save(SERVER, INFO, { accessToken, refreshToken: 'r0', expiresAt, scopes: [] });
  return { tokens, token };
}

const rpc = (init: RequestInit = {}) =>
  new Request('http://127.0.0.1:1/mcp/route-id?x=1', {
    method: 'POST',
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    ...init,
    headers: {
      authorization: 'Bearer loopback-route-token',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': 'sess-1',
      host: '127.0.0.1:1',
      cookie: 'c=d',
      ...(init.headers as Record<string, string> | undefined),
    },
  });

suite('MCP OAuth sign-in (#388): relay', () => {
  test('forwards with the access token instead of the route token; the answer passes through', async () => {
    const { tokens } = await setup();
    const up = upstream((t) => t === 'at');
    const needs: string[] = [];
    const relay = createOAuthRelay({
      name: 'slack',
      server: SERVER,
      tokens,
      fetchFn: up.fetchFn,
      onNeedsSignIn: (r) => needs.push(r),
      warn: () => undefined,
    });
    const res = await relay.fetch(rpc());
    assert.equal(res.status, 200);
    assert.match(await res.text(), /"result":\{\}/);
    assert.equal(res.headers.get('mcp-session-id'), 'sess-1');
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(res.headers.get('content-encoding'), null);
    assert.equal(res.headers.get('set-cookie'), null);
    const sent = up.seen[0];
    assert.ok(sent);
    assert.equal(sent.url, `${MCP}?x=1`);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.headers.get('authorization'), 'Bearer at');
    assert.equal(sent.headers.get('mcp-session-id'), 'sess-1');
    assert.equal(sent.headers.get('cookie'), null);
    assert.equal(sent.headers.get('host'), null);
    assert.equal(up.bodies[0], '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    assert.deepEqual(needs, []);
    // GET (an SSE stream) and DELETE (end the MCP session) pass too, GET without a body.
    await relay.fetch(rpc({ method: 'GET', body: null }));
    assert.equal(up.seen[1]?.method, 'GET');
    assert.equal(up.bodies[1], '');
    await relay.fetch(rpc({ method: 'DELETE', body: null }));
    assert.equal(up.seen[2]?.method, 'DELETE');
  });

  test('a token near expiry is refreshed first; a 401 refreshes once and retries', async () => {
    const { tokens, token } = await setup('old', Date.now() + 10_000);
    const up = upstream((t) => t === 'fresh-2');
    const relay = createOAuthRelay({
      name: 'slack',
      server: SERVER,
      tokens,
      fetchFn: up.fetchFn,
      onNeedsSignIn: () => assert.fail('no sign-in needed'),
      warn: () => undefined,
    });
    const res = await relay.fetch(rpc());
    assert.equal(res.status, 200);
    assert.deepEqual(
      up.seen.map((r) => r.headers.get('authorization')),
      ['Bearer fresh-1', 'Bearer fresh-2'],
    );
    assert.equal(token.state.refreshes, 2);
    assert.equal(up.bodies[1], up.bodies[0], 'the retry sends the same body');
  });

  test('a refused refresh: 401 with a JSON-RPC error, no challenge; reported once; works again after a sign-in', async () => {
    const { tokens, token } = await setup('old', Date.now() + 10_000);
    token.state.refuse = true;
    let accept = 'none';
    const up = upstream((t) => t === accept);
    const needs: string[] = [];
    const relay = createOAuthRelay({
      name: 'slack',
      server: SERVER,
      tokens,
      fetchFn: up.fetchFn,
      onNeedsSignIn: (r) => needs.push(r),
      warn: () => undefined,
    });
    const res = await relay.fetch(rpc());
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), null);
    const body = (await res.json()) as { error: { message: string } };
    assert.match(
      body.error.message,
      /"slack" needs a sign-in \(sign-in expired\)\. Sign in from Manage MCP Servers/,
    );
    assert.equal(up.seen.length, 0, 'nothing sent upstream without a token');
    await relay.fetch(rpc());
    assert.deepEqual(needs, ['sign-in expired'], 'reported once');
    // The user signs in again: the same relay (a running session) works without a reconnect.
    await tokens.save(SERVER, INFO, { accessToken: 'new', scopes: [] });
    accept = 'new';
    assert.equal((await relay.fetch(rpc())).status, 200);
    // And a later expiry is reported again.
    accept = 'none';
    token.state.refuse = true;
    await tokens.save(SERVER, INFO, { accessToken: 'old2', refreshToken: 'r', scopes: [] });
    assert.equal((await relay.fetch(rpc())).status, 401);
    assert.equal(needs.length, 2);
  });

  test('refused even after a successful refresh: the sign-in is marked expired', async () => {
    const { tokens } = await setup();
    const up = upstream(() => false);
    const needs: string[] = [];
    const relay = createOAuthRelay({
      name: 'slack',
      server: SERVER,
      tokens,
      fetchFn: up.fetchFn,
      onNeedsSignIn: (r) => needs.push(r),
      warn: () => undefined,
    });
    assert.equal((await relay.fetch(rpc())).status, 401);
    assert.deepEqual(needs, ['the server refused the sign-in']);
    assert.equal(await tokens.needsSignInReason(SERVER), 'sign-in expired');
  });

  test('never signed in; upstream unreachable; a failing refresh (network) is a 502', async () => {
    const tokens = new McpOAuthTokens(secrets(), tokenEndpoint().fetchFn);
    const warnings: string[] = [];
    const needs: string[] = [];
    const make = (fetchFn: RelayFetch, t = tokens) =>
      createOAuthRelay({
        name: 'slack',
        server: SERVER,
        tokens: t,
        fetchFn,
        onNeedsSignIn: (r) => needs.push(r),
        warn: (m) => warnings.push(m),
      });
    assert.equal((await make(upstream(() => true).fetchFn).fetch(rpc())).status, 401);
    assert.deepEqual(needs, ['needs sign-in']);
    const { tokens: signedIn } = await setup();
    const down = await make(() => Promise.reject(new TypeError('fetch failed')), signedIn).fetch(
      rpc(),
    );
    assert.equal(down.status, 502);
    assert.match(
      ((await down.json()) as { error: { message: string } }).error.message,
      /could not reach mcp.example.com \(fetch failed\)/,
    );
    assert.match(warnings.at(0) ?? '', /MCP server "slack": could not reach/);
    const offline: OAuthFetch = () => Promise.reject(new Error('offline'));
    const expiring = new McpOAuthTokens(secrets(), offline);
    await expiring.save(SERVER, INFO, {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: 1,
      scopes: [],
    });
    const res = await make(upstream(() => true).fetchFn, expiring).fetch(rpc());
    assert.equal(res.status, 502);
    assert.equal(await expiring.state(SERVER), 'signed-in', 'a network failure keeps the sign-in');
  });

  test('through the loopback route: the route token is checked there and never forwarded', async () => {
    const { tokens } = await setup();
    const up = upstream((t) => t === 'at');
    const loopback = new LoopbackMcpServer(new MemoryLogger());
    try {
      const reg = await loopback.registerHandler(
        createOAuthRelay({
          name: 'slack',
          server: SERVER,
          tokens,
          fetchFn: up.fetchFn,
          onNeedsSignIn: () => undefined,
          warn: () => undefined,
        }),
      );
      const call = (auth: string) =>
        fetch(reg.url, {
          method: 'POST',
          headers: {
            authorization: auth,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
        });
      assert.equal((await call('Bearer wrong')).status, 401);
      assert.equal(up.seen.length, 0);
      const ok = await call(`Bearer ${reg.token}`);
      assert.equal(ok.status, 200);
      assert.match(await ok.text(), /"result"/);
      assert.equal(up.seen[0]?.headers.get('authorization'), 'Bearer at');
      assert.equal(
        JSON.stringify([...(up.seen.at(0)?.headers.entries() ?? [])]).includes(reg.token),
        false,
      );
      await reg.dispose();
      assert.equal((await call(`Bearer ${reg.token}`)).status, 404);
    } finally {
      await loopback.dispose();
    }
  });
});
