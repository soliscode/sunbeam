/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  McpOAuthTokens,
  NeedsSignInError,
  type TokenSecrets,
} from '../../src/mcp/oauth/McpOAuthTokens';
import {
  authorizeUrl,
  discover,
  exchangeCode,
  newState,
  OAuthError,
  type OAuthFetch,
  type OAuthServerInfo,
  parseTokenResponse,
  pkcePair,
  refreshTokens,
  resourceMetadataUrl,
  revokeTokens,
} from '../../src/mcp/oauth/oauthClient';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | undefined;
}
type Reply = { status: number; headers?: Record<string, string>; body?: unknown } | Error;

/** A fetch answering `METHOD url` from `routes` (404 otherwise) and recording every call. */
function fakeFetch(routes: Record<string, Reply | ((call: Call) => Reply)>) {
  const calls: Call[] = [];
  const fetchFn: OAuthFetch = (url, init) => {
    const call = { method: init.method, url, headers: init.headers, body: init.body };
    calls.push(call);
    const route = routes[`${init.method} ${url}`];
    const reply = typeof route === 'function' ? route(call) : (route ?? { status: 404 });
    if (reply instanceof Error) return Promise.reject(reply);
    const headers = new Map(
      Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    return Promise.resolve({
      status: reply.status,
      headers: { get: (n: string) => headers.get(n.toLowerCase()) ?? null },
      text: () =>
        Promise.resolve(
          typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}),
        ),
    });
  };
  return { fetchFn, calls };
}

const MCP = 'https://mcp.example.com/mcp';
const AS = 'https://auth.example.com';
const INFO: OAuthServerInfo = {
  resource: 'https://mcp.example.com',
  issuer: AS,
  authorizationEndpoint: `${AS}/authorize`,
  tokenEndpoint: `${AS}/token`,
};

/** A server like Slack's: 401 with resource_metadata, resource metadata, auth server metadata. */
function slackLike(asMeta: Record<string, unknown> = {}) {
  return {
    [`POST ${MCP}`]: {
      status: 401,
      headers: { 'WWW-Authenticate': `Bearer resource_metadata="${AS}/rm"` },
    },
    [`GET ${AS}/rm`]: {
      status: 200,
      body: { resource: 'https://mcp.example.com', authorization_servers: [AS] },
    },
    [`GET ${AS}/.well-known/oauth-authorization-server`]: {
      status: 200,
      body: {
        issuer: AS,
        authorization_endpoint: `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
        code_challenge_methods_supported: ['S256'],
        ...asMeta,
      },
    },
  };
}

const form = (body: string | undefined) => Object.fromEntries(new URLSearchParams(body ?? ''));

suite('MCP OAuth sign-in (#388): OAuth client', () => {
  test('discovery follows the 401 challenge to the authorization server', async () => {
    const { fetchFn, calls } = fakeFetch(slackLike({ revocation_endpoint: `${AS}/revoke` }));
    const info = await discover(MCP, fetchFn);
    assert.deepEqual(info, { ...INFO, revocationEndpoint: `${AS}/revoke` });
    assert.equal(calls.at(0)?.method, 'POST');
    assert.match(calls.at(0)?.body ?? '', /"method":"initialize"/);
    assert.equal(calls.at(0)?.headers['authorization'], undefined);
  });

  test('discovery falls back to the well-known URLs (path-aware first) and OpenID configuration', async () => {
    const { fetchFn, calls } = fakeFetch({
      [`POST ${MCP}`]: { status: 401, headers: { 'www-authenticate': 'Bearer' } },
      [`GET https://mcp.example.com/.well-known/oauth-protected-resource`]: {
        status: 200,
        body: { resource: MCP, authorization_servers: [`${AS}/tenant`] },
      },
      [`GET ${AS}/.well-known/openid-configuration/tenant`]: {
        status: 200,
        body: {
          issuer: `${AS}/tenant`,
          authorization_endpoint: `${AS}/a`,
          token_endpoint: `${AS}/t`,
        },
      },
    });
    const info = await discover(MCP, fetchFn);
    assert.equal(info.resource, MCP);
    assert.equal(info.tokenEndpoint, `${AS}/t`);
    assert.equal(info.revocationEndpoint, undefined);
    assert.deepEqual(
      calls.map((c) => c.url),
      [
        MCP,
        'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
        'https://mcp.example.com/.well-known/oauth-protected-resource',
        `${AS}/.well-known/oauth-authorization-server/tenant`,
        `${AS}/.well-known/oauth-authorization-server`,
        `${AS}/.well-known/openid-configuration/tenant`,
      ],
    );
  });

  test('discovery errors say what is missing', async () => {
    const no401 = fakeFetch({ [`POST ${MCP}`]: { status: 200 } });
    await assert.rejects(discover(MCP, no401.fetchFn), /did not ask for a sign-in \(HTTP 200\)/);
    const noMeta = fakeFetch({ [`POST ${MCP}`]: { status: 401 } });
    await assert.rejects(discover(MCP, noMeta.fetchFn), /no OAuth resource metadata/);
    const noAs = fakeFetch({
      ...slackLike(),
      [`GET ${AS}/.well-known/oauth-authorization-server`]: { status: 500 },
    });
    await assert.rejects(discover(MCP, noAs.fetchFn), /No authorization server metadata/);
    const noPkce = fakeFetch(slackLike({ code_challenge_methods_supported: ['plain'] }));
    await assert.rejects(discover(MCP, noPkce.fetchFn), /does not support PKCE/);
    const insecure = fakeFetch(slackLike({ token_endpoint: 'http://auth.example.com/token' }));
    await assert.rejects(
      discover(MCP, insecure.fetchFn),
      /token endpoint is missing or not an https URL/,
    );
    const down = fakeFetch({ [`POST ${MCP}`]: new TypeError('fetch failed') });
    await assert.rejects(discover(MCP, down.fetchFn), (e: unknown) => {
      assert.ok(e instanceof OAuthError);
      assert.equal(e.message, 'Could not reach mcp.example.com.');
      assert.equal(e.reauthenticate, false);
      return true;
    });
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const slow = fakeFetch({ [`POST ${MCP}`]: timeout });
    await assert.rejects(discover(MCP, slow.fetchFn), /did not answer within 15 s/);
  });

  test('loopback http endpoints are allowed (local servers); a garbage header is no URL', async () => {
    const local = 'http://127.0.0.1:9/mcp';
    const { fetchFn } = fakeFetch({
      [`POST ${local}`]: {
        status: 401,
        headers: { 'www-authenticate': 'Bearer resource_metadata="http://127.0.0.1:9/rm"' },
      },
      'GET http://127.0.0.1:9/rm': {
        status: 200,
        body: { resource: 'http://127.0.0.1:9/mcp', authorization_servers: ['http://localhost:9'] },
      },
      'GET http://localhost:9/.well-known/oauth-authorization-server': {
        status: 200,
        body: {
          issuer: 'http://localhost:9',
          authorization_endpoint: 'http://localhost:9/a',
          token_endpoint: 'http://localhost:9/t',
        },
      },
    });
    assert.equal((await discover(local, fetchFn)).tokenEndpoint, 'http://localhost:9/t');
    assert.equal(resourceMetadataUrl('Bearer realm="x"'), undefined);
    assert.equal(resourceMetadataUrl(null), undefined);
  });

  test('PKCE pair, state and the authorize URL', () => {
    const { verifier, challenge } = pkcePair();
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
    assert.notEqual(pkcePair().verifier, verifier);
    assert.match(newState(), /^[A-Za-z0-9_-]{22}$/);
    const url = new URL(
      authorizeUrl(
        { ...INFO, authorizationEndpoint: `${AS}/authorize?team=T1` },
        {
          clientId: '123.456',
          scopes: ['chat:write', 'users:read'],
          redirectUri: 'http://localhost:29170/callback',
          challenge,
          state: 's',
        },
      ),
    );
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      team: 'T1',
      response_type: 'code',
      client_id: '123.456',
      redirect_uri: 'http://localhost:29170/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's',
      resource: 'https://mcp.example.com',
      scope: 'chat:write users:read',
    });
    const noScopes = new URL(
      authorizeUrl(INFO, {
        clientId: 'c',
        scopes: [],
        redirectUri: 'r',
        challenge: 'x',
        state: 's',
      }),
    );
    assert.equal(noScopes.searchParams.has('scope'), false);
  });

  test('code exchange: PKCE, no client secret; Slack and OAuth token responses', async () => {
    const { fetchFn, calls } = fakeFetch({
      [`POST ${AS}/token`]: {
        status: 200,
        body: {
          ok: true,
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          expires_in: 43200,
          scope: 'chat:write,users:read',
        },
      },
    });
    const tokens = await exchangeCode(
      fetchFn,
      INFO,
      { clientId: 'c', code: 'k', verifier: 'v', redirectUri: 'r', scopes: ['chat:write'] },
      () => 1000,
    );
    assert.deepEqual(tokens, {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: 1000 + 43200 * 1000,
      scopes: ['chat:write', 'users:read'],
    });
    assert.deepEqual(form(calls.at(0)?.body), {
      grant_type: 'authorization_code',
      client_id: 'c',
      code: 'k',
      code_verifier: 'v',
      redirect_uri: 'r',
      resource: 'https://mcp.example.com',
    });
    assert.equal(calls.at(0)?.headers['content-type'], 'application/x-www-form-urlencoded');
  });

  test('token responses: authed_user nesting, no expiry, errors with and without a new sign-in needed', () => {
    const nested = parseTokenResponse(
      200,
      JSON.stringify({ ok: true, authed_user: { access_token: 'u', scope: 'a b' } }),
      ['x'],
      0,
    );
    assert.deepEqual(nested, {
      accessToken: 'u',
      refreshToken: undefined,
      expiresAt: undefined,
      scopes: ['a', 'b'],
    });
    const plain = parseTokenResponse(200, '{"access_token":"t"}', ['x'], 0);
    assert.deepEqual(plain.scopes, ['x'], 'no scope in the answer: the ones requested');
    const check = (status: number, body: string, message: RegExp, reauth: boolean) => {
      assert.throws(
        () => parseTokenResponse(status, body, [], 0),
        (e: unknown) => {
          assert.ok(e instanceof OAuthError);
          assert.match(e.message, message);
          assert.equal(e.reauthenticate, reauth, body);
          return true;
        },
      );
    };
    check(
      200,
      '{"ok":false,"error":"invalid_refresh_token"}',
      /refused: invalid_refresh_token/,
      true,
    );
    check(
      400,
      '{"error":"invalid_grant","error_description":"expired"}',
      /invalid_grant \(expired\)/,
      true,
    );
    check(200, '{"ok":false,"error":"invalid_code"}', /invalid_code/, false);
    check(503, '{}', /http_503/, false);
    check(502, '<html>', /HTTP 502 without JSON/, false);
    check(200, '{"ok":true}', /without an access token/, false);
  });

  test('refresh keeps the old refresh token when none is returned; rotation replaces it', async () => {
    const old = { accessToken: 'a1', refreshToken: 'r1', expiresAt: 5, scopes: ['s'] };
    const same = fakeFetch({
      [`POST ${AS}/token`]: { status: 200, body: { access_token: 'a2', expires_in: 10 } },
    });
    const kept = await refreshTokens(same.fetchFn, INFO, 'c', old, () => 0);
    assert.deepEqual(kept, {
      accessToken: 'a2',
      refreshToken: 'r1',
      expiresAt: 10_000,
      scopes: ['s'],
    });
    assert.deepEqual(form(same.calls.at(0)?.body), {
      grant_type: 'refresh_token',
      client_id: 'c',
      refresh_token: 'r1',
      resource: 'https://mcp.example.com',
    });
    const rotate = fakeFetch({
      [`POST ${AS}/token`]: { status: 200, body: { access_token: 'a2', refresh_token: 'r2' } },
    });
    assert.equal((await refreshTokens(rotate.fetchFn, INFO, 'c', old)).refreshToken, 'r2');
    await assert.rejects(
      refreshTokens(rotate.fetchFn, INFO, 'c', { accessToken: 'a', scopes: [] }),
      (e: unknown) => e instanceof OAuthError && e.reauthenticate,
    );
  });

  test('revocation: refresh token first, only with an endpoint, failures swallowed', async () => {
    const tokens = { accessToken: 'a', refreshToken: 'r', scopes: [] };
    const none = fakeFetch({});
    assert.equal(await revokeTokens(none.fetchFn, INFO, 'c', tokens), false);
    assert.equal(none.calls.length, 0);
    const info = { ...INFO, revocationEndpoint: `${AS}/revoke` };
    const ok = fakeFetch({ [`POST ${AS}/revoke`]: { status: 200 } });
    assert.equal(await revokeTokens(ok.fetchFn, info, 'c', tokens), true);
    assert.deepEqual(form(ok.calls.at(0)?.body), {
      token: 'r',
      token_type_hint: 'refresh_token',
      client_id: 'c',
    });
    await revokeTokens(ok.fetchFn, info, 'c', { accessToken: 'a', scopes: [] });
    assert.deepEqual(form(ok.calls.at(1)?.body), {
      token: 'a',
      token_type_hint: 'access_token',
      client_id: 'c',
    });
    const down = fakeFetch({ [`POST ${AS}/revoke`]: new Error('down') });
    assert.equal(await revokeTokens(down.fetchFn, info, 'c', tokens), false);
  });
});

function secrets(): TokenSecrets & { kv: Map<string, string> } {
  const kv = new Map<string, string>();
  return {
    kv,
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

const SERVER = { url: MCP, clientId: 'c', scopes: ['chat:write'] };

suite('MCP OAuth sign-in (#388): token store', () => {
  test('save, state, valid token without a refresh; keyed by URL and client ID', async () => {
    const s = secrets();
    const { fetchFn, calls } = fakeFetch({});
    let now = 0;
    const store = new McpOAuthTokens(s, fetchFn, () => now);
    const changes: unknown[] = [];
    store.onDidChange((k) => changes.push(k));
    assert.equal(await store.state(SERVER), 'needs-sign-in');
    assert.equal(await store.needsSignInReason(SERVER), 'needs sign-in');
    await store.save(SERVER, INFO, {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: 120_000,
      scopes: ['chat:write'],
    });
    assert.deepEqual(changes, [SERVER]);
    assert.equal(await store.state(SERVER), 'signed-in');
    assert.equal(await store.accessToken(SERVER), 'a');
    assert.equal(calls.length, 0);
    assert.deepEqual([...s.kv.keys()], [`sunbeam.mcpOAuth:${JSON.stringify([MCP, 'c'])}`]);
    assert.equal(McpOAuthTokens.owns([...s.kv.keys()][0] ?? ''), true);
    assert.equal(McpOAuthTokens.owns('other'), false);
    assert.equal(await store.state({ ...SERVER, clientId: 'other' }), 'needs-sign-in');
    assert.equal(await store.state({ ...SERVER, url: `${MCP}/2` }), 'needs-sign-in');
    // Scopes in another order are the same; a changed set needs a new sign-in.
    assert.equal(
      await store.state({ ...SERVER, scopes: ['chat:write', 'chat:write'] }),
      'signed-in',
    );
    assert.equal(
      await store.needsSignInReason({ ...SERVER, scopes: ['users:read'] }),
      'scopes changed: sign in again',
    );
    await assert.rejects(store.accessToken({ ...SERVER, scopes: [] }), NeedsSignInError);
    now = 61_000; // expires within a minute from here
    await assert.rejects(store.accessToken(SERVER), OAuthError, 'refresh tried (404 here)');
    assert.equal(
      await store.state(SERVER),
      'signed-in',
      'a failed refresh (not refused) keeps the sign-in',
    );
  });

  test('refresh near expiry, one at a time; the rotated token is saved', async () => {
    const s = secrets();
    let n = 0;
    const { fetchFn, calls } = fakeFetch({
      [`POST ${AS}/token`]: () => {
        n++;
        return {
          status: 200,
          body: { access_token: `a${n + 1}`, refresh_token: `r${n + 1}`, expires_in: 3600 },
        };
      },
    });
    const store = new McpOAuthTokens(s, fetchFn, () => 1_000_000);
    await store.save(SERVER, INFO, {
      accessToken: 'a1',
      refreshToken: 'r1',
      expiresAt: 1_030_000,
      scopes: [],
    });
    const [x, y] = await Promise.all([store.accessToken(SERVER), store.accessToken(SERVER)]);
    assert.equal(x, 'a2');
    assert.equal(y, 'a2');
    assert.equal(calls.length, 1);
    assert.equal(await store.accessToken(SERVER), 'a2', 'fresh now: no refresh');
    assert.equal(await store.accessToken(SERVER, 'a2'), 'a3', 'the server refused a2');
    assert.equal(
      await store.accessToken(SERVER, 'a2'),
      'a3',
      'a2 was replaced already: no refresh',
    );
    assert.equal(calls.length, 2);
    const saved = JSON.parse([...s.kv.values()][0] ?? '{}') as { tokens: { refreshToken: string } };
    assert.equal(saved.tokens.refreshToken, 'r3');
  });

  test('a refused refresh marks the sign-in expired, unless another window refreshed meanwhile', async () => {
    const s = secrets();
    const refused = { status: 200, body: { ok: false, error: 'invalid_refresh_token' } };
    const other = new McpOAuthTokens(s, fakeFetch({}).fetchFn);
    let sneak = false;
    const { fetchFn } = fakeFetch({
      [`POST ${AS}/token`]: () => {
        // Another window rotates the tokens while this refresh is on its way.
        if (sneak)
          void other.save(SERVER, INFO, {
            accessToken: 'b',
            refreshToken: 'r2',
            expiresAt: 10_000_000,
            scopes: [],
          });
        return refused;
      },
    });
    const store = new McpOAuthTokens(s, fetchFn, () => 0);
    const changes: unknown[] = [];
    store.onDidChange((k) => changes.push(k));
    await store.save(SERVER, INFO, {
      accessToken: 'a',
      refreshToken: 'r1',
      expiresAt: 1,
      scopes: [],
    });
    sneak = true;
    assert.equal(await store.accessToken(SERVER), 'b');
    sneak = false;
    await assert.rejects(store.accessToken(SERVER, 'b'), (e: unknown) => {
      assert.ok(e instanceof NeedsSignInError);
      assert.equal(e.reason, 'sign-in expired');
      return true;
    });
    assert.equal(await store.state(SERVER), 'needs-sign-in');
    assert.equal(await store.needsSignInReason(SERVER), 'sign-in expired');
    assert.equal(changes.length, 2, 'saved, then expired');
    await assert.rejects(store.accessToken(SERVER), /sign-in expired/);
    // SecretStorage reports this store's own writes too: they are not news.
    const key = McpOAuthTokens.keyOf(SERVER);
    await store.changedElsewhere(key);
    assert.equal(changes.length, 2);
    // Another window's change reaches listeners as that server; foreign keys are ignored.
    await other.signOut(SERVER);
    await store.changedElsewhere(key);
    assert.deepEqual(changes.at(-1), { url: MCP, clientId: 'c', scopes: [] });
    await store.changedElsewhere('other.key');
    assert.equal(changes.length, 3);
  });

  test('sign out forgets and revokes; a broken record counts as signed out', async () => {
    const s = secrets();
    const { fetchFn, calls } = fakeFetch({ [`POST ${AS}/revoke`]: { status: 200 } });
    const store = new McpOAuthTokens(s, fetchFn);
    assert.equal(await store.signOut(SERVER), false, 'nothing to revoke');
    await store.save(
      SERVER,
      { ...INFO, revocationEndpoint: `${AS}/revoke` },
      { accessToken: 'a', scopes: [] },
    );
    assert.equal(await store.signOut(SERVER), true);
    assert.equal(s.kv.size, 0);
    assert.equal(calls.length, 1);
    for (const broken of ['not json', '[]', '{"info":{},"tokens":{}}']) {
      s.kv.set(McpOAuthTokens.keyOf(SERVER), broken);
      assert.equal(await store.state(SERVER), 'needs-sign-in', broken);
    }
  });
});
