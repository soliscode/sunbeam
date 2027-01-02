/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** #388 review: regression tests for the review findings on MCP sign-in (client, token store, relay, bridge). */
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { runBridge } from '../../src/mcp/bridge/stdioBridge';
import {
  McpOAuthTokens,
  NeedsSignInError,
  type TokenSecrets,
} from '../../src/mcp/oauth/McpOAuthTokens';
import {
  discover,
  exchangeCode,
  OAuthError,
  type OAuthFetch,
  type OAuthResponse,
  type OAuthServerInfo,
  readLimited,
  withDeadline,
} from '../../src/mcp/oauth/oauthClient';
import { createOAuthRelay, type RelayFetch } from '../../src/mcp/oauth/oauthRelay';
import { signIn } from '../../src/mcp/oauth/signIn';

const MCP = 'https://mcp.example.com/mcp';
const AS = 'https://auth.example.com';
const SERVER = { url: MCP, clientId: 'c', scopes: [] };
const INFO: OAuthServerInfo = {
  resource: 'https://mcp.example.com',
  issuer: AS,
  authorizationEndpoint: `${AS}/authorize`,
  tokenEndpoint: `${AS}/token`,
};

interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

function response(reply: Reply, text?: () => Promise<string>): OAuthResponse {
  const headers = new Map(
    Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    status: reply.status,
    headers: { get: (n) => headers.get(n.toLowerCase()) ?? null },
    text:
      text ??
      (() =>
        Promise.resolve(
          typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}),
        )),
  };
}

/** A fetch answering `METHOD url` from `routes` (404 otherwise), recording each call's URL and `redirect`. */
function fakeFetch(routes: Record<string, Reply | (() => OAuthResponse)>) {
  const calls: { url: string; redirect: string }[] = [];
  const fetchFn: OAuthFetch = (url, init) => {
    calls.push({ url, redirect: init.redirect });
    const route = routes[`${init.method} ${url}`];
    if (typeof route === 'function') return Promise.resolve(route());
    return Promise.resolve(response(route ?? { status: 404 }));
  };
  return { fetchFn, calls };
}

/** A protected server at `server` whose resource metadata says `resource` and names `AS`. */
function protectedAt(server: string, resource: string, asMeta: Record<string, unknown> = {}) {
  return {
    [`POST ${server}`]: () =>
      response(
        { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${AS}/rm"` } },
        () => Promise.reject(new Error('the probe body must not be read')),
      ),
    [`GET ${AS}/rm`]: { status: 200, body: { resource, authorization_servers: [AS] } },
    [`GET ${AS}/.well-known/oauth-authorization-server`]: {
      status: 200,
      body: {
        issuer: AS,
        authorization_endpoint: `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
        ...asMeta,
      },
    },
  };
}

function secrets() {
  const kv = new Map<string, string>();
  const store: TokenSecrets = {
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
  return { store, kv };
}

/** A promise settled from outside. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<undefined>((r) => {
    resolve = () => {
      r(undefined);
    };
  });
  return { promise, resolve };
}

/** A token endpoint whose answers wait for `release` when `hold` is set; tokens are `a<N>` / `r<N>`. */
function tokenEndpoint() {
  const state = { refreshes: 0, hold: undefined as Promise<unknown> | undefined };
  const fetchFn: OAuthFetch = async () => {
    state.refreshes++;
    const n = state.refreshes;
    if (state.hold) await state.hold;
    return response({
      status: 200,
      body: { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 3600 },
    });
  };
  return { fetchFn, state };
}

suite('MCP OAuth sign-in (#388 review): OAuth client', () => {
  test('a plain http (or invalid) server URL is refused before anything is sent', async () => {
    const { fetchFn, calls } = fakeFetch({});
    for (const url of ['http://mcp.example.com/mcp', 'not a url', ''])
      await assert.rejects(discover(url, fetchFn), (e: unknown) => {
        assert.ok(e instanceof OAuthError);
        assert.match(e.message, /must be an https URL/);
        return true;
      });
    assert.equal(calls.length, 0);
  });

  test('no redirects are followed; the probe body is not read', async () => {
    const { fetchFn, calls } = fakeFetch(protectedAt(MCP, 'https://mcp.example.com'));
    const info = await discover(MCP, fetchFn);
    assert.equal(info.resource, 'https://mcp.example.com');
    assert.ok(calls.length > 0);
    // POSTs refuse redirects; metadata GETs see them (and move on to the next candidate).
    assert.deepEqual(
      calls.map((c) => `${c.redirect} ${c.url}`),
      [`error ${MCP}`, `manual ${AS}/rm`, `manual ${AS}/.well-known/oauth-authorization-server`],
    );
  });

  test('a resource that does not cover the server URL is refused', async () => {
    const evil = 'https://evil.example/mcp';
    for (const [server, resource] of [
      [evil, 'https://mcp.slack.com'],
      [MCP, 'https://mcp.example.com/other'],
      [MCP, 'https://mcp.example.com/mc'],
      [MCP, 'http://mcp.example.com'],
    ] as const)
      await assert.rejects(
        discover(server, fakeFetch(protectedAt(server, resource)).fetchFn),
        /claims to be the protected resource/,
        `${server} as ${resource}`,
      );
    // The resource itself, and a path above it, are fine (Slack: https://mcp.slack.com for /mcp).
    for (const resource of [MCP, 'https://mcp.example.com/', 'https://mcp.example.com'])
      assert.equal(
        (await discover(MCP, fakeFetch(protectedAt(MCP, resource)).fetchFn)).resource,
        resource,
      );
  });

  test('metadata naming another issuer is not used', async () => {
    const other = fakeFetch(protectedAt(MCP, MCP, { issuer: 'https://other.example.com' }));
    await assert.rejects(
      discover(MCP, other.fetchFn),
      /No authorization server metadata for the issuer/,
    );
    const missing = fakeFetch(protectedAt(MCP, MCP, { issuer: undefined }));
    await assert.rejects(discover(MCP, missing.fetchFn), /No authorization server metadata/);
    const slash = fakeFetch(protectedAt(MCP, MCP, { issuer: `${AS}/` }));
    assert.equal(
      (await discover(MCP, slash.fetchFn)).issuer,
      AS,
      'a trailing slash is the same issuer',
    );
  });

  test('OpenID Connect discovery appends the suffix to an issuer with a path, before the host root', async () => {
    const issuer = `${AS}/tenant/v2.0`;
    const { fetchFn, calls } = fakeFetch({
      [`POST ${MCP}`]: {
        status: 401,
        headers: { 'www-authenticate': `Bearer resource_metadata="${AS}/rm"` },
      },
      [`GET ${AS}/rm`]: { status: 200, body: { resource: MCP, authorization_servers: [issuer] } },
      [`GET ${issuer}/.well-known/openid-configuration`]: {
        status: 200,
        body: { issuer, authorization_endpoint: `${issuer}/a`, token_endpoint: `${issuer}/t` },
      },
      // The host root belongs to another tenant: never reached.
      [`GET ${AS}/.well-known/openid-configuration`]: {
        status: 200,
        body: { issuer: AS, authorization_endpoint: `${AS}/a`, token_endpoint: `${AS}/t` },
      },
    });
    assert.equal((await discover(MCP, fetchFn)).tokenEndpoint, `${issuer}/t`);
    assert.deepEqual(
      calls.slice(-2).map((c) => c.url),
      [
        `${AS}/.well-known/openid-configuration/tenant/v2.0`,
        `${issuer}/.well-known/openid-configuration`,
      ],
    );
  });

  test('a null or empty revocation endpoint means none', async () => {
    for (const revocation_endpoint of [null, ''])
      assert.equal(
        (await discover(MCP, fakeFetch(protectedAt(MCP, MCP, { revocation_endpoint })).fetchFn))
          .revocationEndpoint,
        undefined,
      );
  });

  test('a body that fails or stalls is an OAuthError; a large body is cut off and cancelled', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const stalls: OAuthFetch = () =>
      Promise.resolve(response({ status: 200 }, () => Promise.reject(timeout)));
    await assert.rejects(
      exchangeCode(stalls, INFO, {
        clientId: 'c',
        code: 'x',
        verifier: 'v',
        redirectUri: 'r',
        scopes: [],
      }),
      (e: unknown) => e instanceof OAuthError && e.message.includes('did not answer within 15 s'),
    );
    let pulled = 0;
    let cancelled = false;
    const huge = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const text = await readLimited({ ...response({ status: 200 }), body: huge }, 4000);
    assert.equal(text.length, 4000);
    assert.ok(cancelled);
    assert.ok(pulled < 10);
  });
});

suite('MCP OAuth sign-in (#388 review): token store races', () => {
  async function signedIn(expiresAt = 0) {
    const s = secrets();
    const t = tokenEndpoint();
    const store = new McpOAuthTokens(s.store, t.fetchFn, () => 1_000_000);
    await store.save(SERVER, INFO, {
      accessToken: 'a0',
      refreshToken: 'r0',
      expiresAt,
      scopes: [],
    });
    return { ...s, ...t, store };
  }

  test('signing out during a refresh stays signed out', async () => {
    const { store, state, kv } = await signedIn();
    const release = deferred();
    state.hold = release.promise;
    const token = store.accessToken(SERVER);
    await new Promise((r) => setTimeout(r, 5));
    await store.signOut(SERVER);
    release.resolve();
    await assert.rejects(token, NeedsSignInError);
    assert.equal(kv.size, 0, 'the refreshed tokens were not written back');
    assert.equal(await store.state(SERVER), 'needs-sign-in');
  });

  test('a new sign-in during a refresh is kept, and its token used', async () => {
    const { store, state } = await signedIn();
    const release = deferred();
    state.hold = release.promise;
    const token = store.accessToken(SERVER);
    await new Promise((r) => setTimeout(r, 5));
    await store.save(SERVER, INFO, { accessToken: 'new', refreshToken: 'rn', scopes: [] });
    release.resolve();
    assert.equal(await token, 'new');
    assert.equal(await store.accessToken(SERVER), 'new');
  });

  test('a refused token is refreshed once for every caller; a replaced one not again', async () => {
    const { store, state } = await signedIn(10_000_000);
    // A normal read running while the server refuses a0 must not hand a0 back to the refusing caller.
    const [plain, x, y] = await Promise.all([
      store.accessToken(SERVER),
      store.accessToken(SERVER, 'a0'),
      store.accessToken(SERVER, 'a0'),
    ]);
    assert.equal(plain, 'a0');
    assert.equal(x, 'a1');
    assert.equal(y, 'a1');
    assert.equal(state.refreshes, 1);
    assert.equal(await store.accessToken(SERVER, 'a0'), 'a1', 'a0 is replaced already');
    assert.equal(state.refreshes, 1);
  });

  test('expire marks only the token that was refused', async () => {
    const { store } = await signedIn(10_000_000);
    await store.expire(SERVER, 'stale');
    assert.equal(await store.state(SERVER), 'signed-in');
    await store.expire(SERVER, 'a0');
    assert.equal(await store.needsSignInReason(SERVER), 'sign-in expired');
  });
});

suite('MCP OAuth sign-in (#388 review): relay', () => {
  const rpc = (query = '') =>
    new Request(`http://127.0.0.1:1/mcp/route${query}`, {
      method: 'POST',
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      headers: { 'content-type': 'application/json' },
    });

  test('a server URL on plain http gets no token', async () => {
    const { store } = secrets();
    const tokens = new McpOAuthTokens(store, tokenEndpoint().fetchFn);
    const warnings: string[] = [];
    let called = false;
    const relay = createOAuthRelay({
      name: 'plain',
      server: { ...SERVER, url: 'http://mcp.example.com/mcp' },
      tokens,
      fetchFn: () => {
        called = true;
        return Promise.resolve(new Response('{}'));
      },
      onNeedsSignIn: () => undefined,
      warn: (m) => warnings.push(m),
    });
    const res = await relay.fetch(rpc());
    assert.equal(res.status, 502);
    assert.match(await res.text(), /must be an https URL/);
    assert.equal(called, false);
    assert.equal(warnings.length, 1);
  });

  test("the client's query joins the server URL's own", async () => {
    const s = secrets();
    const tokens = new McpOAuthTokens(s.store, tokenEndpoint().fetchFn);
    await tokens.save({ ...SERVER, url: `${MCP}?team=T1` }, INFO, {
      accessToken: 'at',
      scopes: [],
    });
    const seen: string[] = [];
    const relay = createOAuthRelay({
      name: 'q',
      server: { ...SERVER, url: `${MCP}?team=T1` },
      tokens,
      fetchFn: (r) => {
        seen.push(r.url);
        return Promise.resolve(
          new Response('{}', { headers: { 'content-type': 'application/json' } }),
        );
      },
      onNeedsSignIn: () => undefined,
      warn: () => undefined,
    });
    await relay.fetch(rpc('?x=1'));
    assert.deepEqual(seen, [`${MCP}?team=T1&x=1`]);
  });

  test('parallel 401s refresh once and keep the sign-in', async () => {
    const s = secrets();
    const t = tokenEndpoint();
    const tokens = new McpOAuthTokens(s.store, t.fetchFn);
    await tokens.save(SERVER, INFO, { accessToken: 'a0', refreshToken: 'r0', scopes: [] });
    // The server refuses a0, and every token but the newest (a refresh invalidates the one before).
    const fetchFn: RelayFetch = (r) =>
      Promise.resolve(
        r.headers.get('authorization') === `Bearer a${t.state.refreshes}` && t.state.refreshes > 0
          ? new Response('{}', { headers: { 'content-type': 'application/json' } })
          : new Response('', { status: 401 }),
      );
    const needs: string[] = [];
    const relay = createOAuthRelay({
      name: 'p',
      server: SERVER,
      tokens,
      fetchFn,
      onNeedsSignIn: (r) => needs.push(r),
      warn: () => undefined,
    });
    const [x, y] = await Promise.all([relay.fetch(rpc()), relay.fetch(rpc())]);
    assert.deepEqual([x.status, y.status], [200, 200]);
    assert.equal(t.state.refreshes, 1);
    assert.equal(await tokens.state(SERVER), 'signed-in');
    assert.deepEqual(needs, []);
  });
});

suite('MCP OAuth sign-in (#388 review): stdio bridge', () => {
  test('SSE events reach the agent as they arrive, before the stream ends', async () => {
    let push!: (text: string) => void;
    let end!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        push = (t) => {
          c.enqueue(enc.encode(t));
        };
        end = () => {
          c.close();
        };
      },
    });
    const fetchFn = (() =>
      Promise.resolve(
        new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
      )) as unknown as typeof fetch;
    const input = new PassThrough();
    const lines: string[] = [];
    const done = runBridge({
      url: 'http://x',
      token: 't',
      input,
      write: (l) => lines.push(l),
      fetch: fetchFn,
    });
    input.write('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"slow"}}\n');
    await new Promise((r) => setTimeout(r, 10));
    push('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
    push('data: {"jsonrpc":"2.0","id":7,');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(lines, ['{"jsonrpc":"2.0","method":"notifications/progress"}']);
    push('"result":{}}\r\n\r\n');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lines.length, 2, 'the reply is there while the stream is still open');
    end();
    input.end();
    await done;
    assert.equal(lines[1], '{"jsonrpc":"2.0","id":7,"result":{}}');
  });

  test('a new initialize, and a 404, drop the MCP session ID', async () => {
    const sent: (string | null)[] = [];
    let status = 200;
    const fetchFn = ((_url: string, init: { headers: Record<string, string> }) => {
      sent.push(init.headers['mcp-session-id'] ?? null);
      return Promise.resolve(
        new Response(status === 404 ? '' : '{"jsonrpc":"2.0","id":1,"result":{}}', {
          status,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' },
        }),
      );
    }) as unknown as typeof fetch;
    const input = new PassThrough();
    const lines: string[] = [];
    const done = runBridge({
      url: 'http://x',
      token: 't',
      input,
      write: (l) => lines.push(l),
      fetch: fetchFn,
    });
    const send = async (m: string) => {
      input.write(`${m}\n`);
      await new Promise((r) => setTimeout(r, 15));
    };
    await send('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
    await send('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
    await send('{"jsonrpc":"2.0","id":3,"method":"initialize","params":{}}');
    status = 404;
    await send('{"jsonrpc":"2.0","id":4,"method":"tools/list"}');
    status = 200;
    await send('{"jsonrpc":"2.0","id":5,"method":"tools/list"}');
    input.end();
    await done;
    assert.deepEqual(sent, [null, 's1', null, 's1', null]);
  });
});

suite('MCP OAuth sign-in (#388 review): callback listener', () => {
  function remote(): OAuthFetch {
    return fakeFetch(protectedAt(MCP, MCP)).fetchFn;
  }

  test('a malformed request target is answered 400, and the sign-in goes on', async () => {
    const ac = new AbortController();
    const { store } = secrets();
    let port = 0;
    const opened = deferred();
    const running = signIn(
      SERVER,
      {
        tokens: new McpOAuthTokens(store, remote()),
        fetchFn: remote(),
        port: 0,
        openBrowser: (url) => {
          port = Number(new URL(new URL(url).searchParams.get('redirect_uri') ?? '').port);
          opened.resolve();
          return Promise.resolve(true);
        },
      },
      ac.signal,
    );
    await opened.promise;
    const status = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET // HTTP/1.1\r\nHost: localhost\r\n\r\n');
      });
      socket.once('data', (d) => {
        resolve(d.toString().split('\r\n')[0] ?? '');
        socket.destroy();
      });
      socket.once('error', reject);
    });
    assert.match(status, /^HTTP\/1\.1 400/);
    ac.abort();
    await assert.rejects(running, /cancelled/i);
  });

  test('a program on [::1] at the port is a busy port too', async function () {
    const blocker = http.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        blocker.once('error', reject);
        blocker.listen(0, '::1', resolve);
      });
    } catch {
      this.skip(); // No IPv6 loopback here.
    }
    const port = (blocker.address() as { port: number }).port;
    try {
      const { store } = secrets();
      await assert.rejects(
        signIn(
          SERVER,
          {
            tokens: new McpOAuthTokens(store, remote()),
            fetchFn: remote(),
            port,
            openBrowser: () => Promise.resolve(true),
          },
          new AbortController().signal,
        ),
        new RegExp(`Port ${port} is in use by another program`),
      );
    } finally {
      blocker.close();
    }
  });

  test('a remote window signs in only when the callback is reachable at the registered URL', async () => {
    const { store } = secrets();
    let opened = false;
    const deps = {
      tokens: new McpOAuthTokens(store, remote()),
      fetchFn: remote(),
      port: 0,
      openBrowser: () => {
        opened = true;
        return Promise.resolve(true);
      },
    };
    await assert.rejects(
      signIn(
        SERVER,
        { ...deps, exposeCallback: () => Promise.resolve('http://localhost:1/callback') },
        new AbortController().signal,
      ),
      /runs on a remote machine.*http:\/\/localhost:1/,
    );
    await assert.rejects(
      signIn(
        SERVER,
        { ...deps, exposeCallback: () => Promise.resolve('https://tunnel.example.dev/callback') },
        new AbortController().signal,
      ),
      /runs on a remote machine/,
    );
    assert.equal(opened, false, 'the browser never opens an unreachable sign-in');
    // Forwarded to the same port: the sign-in goes on (cancelled here once the browser opens).
    const ac = new AbortController();
    await assert.rejects(
      signIn(
        SERVER,
        {
          ...deps,
          exposeCallback: (uri) => Promise.resolve(uri.replace('localhost', '127.0.0.1')),
          openBrowser: () => {
            opened = true;
            ac.abort();
            return Promise.resolve(true);
          },
        },
        ac.signal,
      ),
      /cancelled/i,
    );
    assert.equal(opened, true);
  });
});

/** Resolves with `p`, or rejects when it does not settle within `ms` (a hang is a failure, not a stuck suite). */
function within<T>(p: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => {
        reject(new Error(`did not settle within ${ms} ms`));
      }, ms),
    ),
  ]);
}

suite('MCP OAuth sign-in (#388 second review): fixes of the fixes', () => {
  test('a redirecting metadata URL is skipped, not fatal; resource metadata must name its resource', async () => {
    const routes = {
      ...protectedAt(MCP, MCP),
      // The path-aware candidate redirects (a login page); the host root has the metadata.
      [`GET ${AS}/rm`]: { status: 302, headers: { location: '/login' } },
      [`GET https://mcp.example.com/.well-known/oauth-protected-resource/mcp`]: {
        status: 301,
        headers: { location: '/login' },
      },
      [`GET https://mcp.example.com/.well-known/oauth-protected-resource`]: {
        status: 200,
        body: { resource: MCP, authorization_servers: [AS] },
      },
    };
    assert.equal((await discover(MCP, fakeFetch(routes).fetchFn)).tokenEndpoint, `${AS}/token`);
    const unnamed = fakeFetch({
      ...protectedAt(MCP, MCP),
      [`GET ${AS}/rm`]: { status: 200, body: { authorization_servers: [AS] } },
    });
    await assert.rejects(discover(MCP, unnamed.fetchFn), /names no resource/);
  });

  test("a refusal in one window does not discard another window's successful refresh", async () => {
    const s = secrets();
    const release = deferred();
    const okFetch: OAuthFetch = async () => {
      await release.promise;
      return response({
        status: 200,
        body: { access_token: 'b1', refresh_token: 'rb1', expires_in: 3600 },
      });
    };
    const refused: OAuthFetch = () =>
      Promise.resolve(response({ status: 400, body: { error: 'invalid_grant' } }));
    const b = new McpOAuthTokens(s.store, okFetch, () => 1_000_000);
    const a = new McpOAuthTokens(s.store, refused, () => 1_000_000);
    await b.save(SERVER, INFO, { accessToken: 'a0', refreshToken: 'r0', expiresAt: 0, scopes: [] });
    const changes: unknown[] = [];
    b.onDidChange((k) => changes.push(k));
    const fromB = b.accessToken(SERVER);
    await new Promise((r) => setTimeout(r, 5));
    await assert.rejects(a.accessToken(SERVER), /sign-in expired/);
    assert.equal(await b.state(SERVER), 'needs-sign-in', 'A marked it expired meanwhile');
    release.resolve();
    assert.equal(await fromB, 'b1');
    assert.equal(await b.state(SERVER), 'signed-in', "B's new tokens replaced the mark");
    assert.equal(changes.length, 1, 'listeners hear of the recovery');
    assert.equal(await a.accessToken(SERVER), 'b1');
  });

  test('a replacement with the same access token but a new refresh token does not hang the refresh', async () => {
    const s = secrets();
    const release = deferred();
    let calls = 0;
    const fetchFn: OAuthFetch = async () => {
      calls++;
      const n = calls;
      if (n === 1) await release.promise;
      return response({
        status: 200,
        body: { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 3600 },
      });
    };
    const store = new McpOAuthTokens(s.store, fetchFn, () => 1_000_000);
    const other = new McpOAuthTokens(s.store, fetchFn, () => 1_000_000);
    await store.save(SERVER, INFO, {
      accessToken: 'a0',
      refreshToken: 'r0',
      expiresAt: 0,
      scopes: [],
    });
    const token = store.accessToken(SERVER);
    await new Promise((r) => setTimeout(r, 5));
    await other.save(SERVER, INFO, {
      accessToken: 'a0',
      refreshToken: 'rX',
      expiresAt: 0,
      scopes: [],
    });
    release.resolve();
    assert.equal(await within(token), 'a2', 'refreshed again from the replacement');
  });

  test('Sign Out during a refresh revokes the tokens that refresh brought', async () => {
    const s = secrets();
    const release = deferred();
    const revoked: string[] = [];
    const fetchFn: OAuthFetch = async (url, init) => {
      if (url.endsWith('/revoke')) {
        revoked.push(new URLSearchParams(init.body).get('token') ?? '');
        return response({ status: 200 });
      }
      await release.promise;
      return response({ status: 200, body: { access_token: 'a1', refresh_token: 'r1' } });
    };
    const store = new McpOAuthTokens(s.store, fetchFn, () => 1_000_000);
    const info = { ...INFO, revocationEndpoint: `${AS}/revoke` };
    await store.save(SERVER, info, {
      accessToken: 'a0',
      refreshToken: 'r0',
      expiresAt: 0,
      scopes: [],
    });
    const token = store.accessToken(SERVER);
    await new Promise((r) => setTimeout(r, 5));
    await store.signOut(SERVER);
    release.resolve();
    await assert.rejects(token, NeedsSignInError);
    assert.deepEqual(revoked, ['r0', 'r1']);
  });

  test('a short-lived replacement is used for a late 401, not rotated again', async () => {
    const s = secrets();
    const t = tokenEndpoint();
    const store = new McpOAuthTokens(s.store, t.fetchFn, () => 1_000_000);
    await store.save(SERVER, INFO, {
      accessToken: 'a1',
      refreshToken: 'r1',
      expiresAt: 1_030_000, // 30 s left: inside the refresh margin
      scopes: [],
    });
    assert.equal(await store.accessToken(SERVER, 'a0'), 'a1');
    assert.equal(t.state.refreshes, 0);
    await store.accessToken(SERVER);
    assert.equal(t.state.refreshes, 1, 'a normal read still refreshes early');
  });

  test('a sign-in during a refused retry is used, not reported as needing a sign-in', async () => {
    const s = secrets();
    const t = tokenEndpoint();
    const tokens = new McpOAuthTokens(s.store, t.fetchFn);
    await tokens.save(SERVER, INFO, { accessToken: 'a0', refreshToken: 'r0', scopes: [] });
    const fetchFn: RelayFetch = async (r) => {
      const auth = r.headers.get('authorization');
      if (auth === 'Bearer new')
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      // The user signs in while the refreshed token is being refused.
      if (auth === 'Bearer a1')
        await tokens.save(SERVER, INFO, { accessToken: 'new', refreshToken: 'rn', scopes: [] });
      return new Response('', { status: 401 });
    };
    const needs: string[] = [];
    const relay = createOAuthRelay({
      name: 'n',
      server: SERVER,
      tokens,
      fetchFn,
      onNeedsSignIn: (r) => needs.push(r),
      warn: () => undefined,
    });
    const res = await relay.fetch(
      new Request('http://127.0.0.1:1/mcp/route', { method: 'POST', body: '{}' }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(needs, []);
    assert.equal(await tokens.state(SERVER), 'signed-in');
    assert.equal(await tokens.expire(SERVER, 'stale'), false);
  });

  test("a late 404 of an old MCP session keeps the new session's ID", async () => {
    const sent: (string | null)[] = [];
    const held = deferred();
    const fetchFn = (async (
      _url: string,
      init: { headers: Record<string, string>; body: string },
    ) => {
      const m = JSON.parse(init.body) as { id: number; method: string };
      sent.push(`${m.id}:${init.headers['mcp-session-id'] ?? '-'}`);
      if (m.id === 2) {
        await held.promise;
        return new Response('', { status: 404 });
      }
      const id = m.method === 'initialize' ? `s${m.id}` : undefined;
      return new Response(`{"jsonrpc":"2.0","id":${m.id},"result":{}}`, {
        headers: { 'content-type': 'application/json', ...(id ? { 'mcp-session-id': id } : {}) },
      });
    }) as unknown as typeof fetch;
    const input = new PassThrough();
    const done = runBridge({
      url: 'http://x',
      token: 't',
      input,
      write: () => undefined,
      fetch: fetchFn,
    });
    const send = async (m: string) => {
      input.write(`${m}\n`);
      await new Promise((r) => setTimeout(r, 15));
    };
    await send('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
    await send('{"jsonrpc":"2.0","id":2,"method":"tools/list"}'); // held, with s1
    await send('{"jsonrpc":"2.0","id":3,"method":"initialize","params":{}}'); // s3
    held.resolve(); // the late 404 of s1
    await new Promise((r) => setTimeout(r, 15));
    await send('{"jsonrpc":"2.0","id":4,"method":"tools/list"}');
    input.end();
    await done;
    assert.deepEqual(sent, ['1:-', '2:s1', '3:-', '4:s3']);
  });

  test('cancelling while the port is forwarded opens no browser; the forwarded path must match', async () => {
    const { store } = secrets();
    const fetchFn = fakeFetch(protectedAt(MCP, MCP)).fetchFn;
    let opened = 0;
    const base = {
      tokens: new McpOAuthTokens(store, fetchFn),
      fetchFn,
      port: 0,
      openBrowser: () => {
        opened++;
        return Promise.resolve(true);
      },
    };
    const ac = new AbortController();
    const forwarded = deferred();
    const running = signIn(
      SERVER,
      {
        ...base,
        exposeCallback: async (uri) => {
          ac.abort();
          await forwarded.promise;
          return uri;
        },
      },
      ac.signal,
    );
    await assert.rejects(running, /cancelled/i);
    forwarded.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(opened, 0);
    await assert.rejects(
      signIn(
        SERVER,
        { ...base, exposeCallback: (uri) => Promise.resolve(uri.replace('/callback', '/x')) },
        new AbortController().signal,
      ),
      /runs on a remote machine/,
    );
    assert.equal(opened, 0);
  });
});

suite('MCP OAuth sign-in (#388 Slack check): request deadline', () => {
  test('a fetch that ignores its abort signal still ends at the deadline', async () => {
    let aborted = false;
    const started = Date.now();
    await assert.rejects(
      withDeadline(50, (signal) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise<never>(() => undefined);
      }),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    );
    assert.ok(aborted, 'the signal is aborted too');
    assert.ok(Date.now() - started < 1000);
  });

  test('an answer before the deadline is returned and clears the timer', async () => {
    assert.equal(await withDeadline(10_000, () => Promise.resolve('ok')), 'ok');
  });
});
