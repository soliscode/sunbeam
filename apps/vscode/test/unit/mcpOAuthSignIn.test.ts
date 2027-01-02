/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { McpOAuthTokens, type TokenSecrets } from '../../src/mcp/oauth/McpOAuthTokens';
import { OAuthError, type OAuthFetch } from '../../src/mcp/oauth/oauthClient';
import {
  checkServer,
  REDIRECT_URI,
  SIGN_IN_PORT,
  signIn,
  SignInCancelledError,
} from '../../src/mcp/oauth/signIn';

const MCP = 'https://mcp.example.com/mcp';
const AS = 'https://auth.example.com';
const SERVER = { url: MCP, clientId: 'client-1', scopes: ['chat:write'] };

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

/** Discovery, token and MCP endpoints of a Slack-like server; `mcpAuthed` answers the check with the token. */
function remote(opts: { token?: unknown; mcpAuthed?: { status: number; body?: unknown } } = {}) {
  const bodies: Record<string, string>[] = [];
  const fetchFn: OAuthFetch = (url, init) => {
    const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
      Promise.resolve({
        status,
        headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    if (url === MCP && init.headers['authorization'])
      return reply(opts.mcpAuthed?.status ?? 200, opts.mcpAuthed?.body);
    if (url === MCP)
      return reply(401, {}, { 'www-authenticate': `Bearer resource_metadata="${AS}/rm"` });
    if (url === `${AS}/rm`) return reply(200, { resource: MCP, authorization_servers: [AS] });
    if (url === `${AS}/.well-known/oauth-authorization-server`)
      return reply(200, {
        issuer: AS,
        authorization_endpoint: `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
      });
    if (url === `${AS}/token`) {
      bodies.push(Object.fromEntries(new URLSearchParams(init.body ?? '')));
      return reply(
        200,
        opts.token ?? {
          access_token: 'at',
          refresh_token: 'rt',
          expires_in: 3600,
          scope: 'chat:write',
        },
      );
    }
    return reply(404);
  };
  return { fetchFn, bodies };
}

/** A browser that follows the authorize URL straight to the callback with `answer` (default: a code). */
function browser(
  answer: (authorize: URL) => Record<string, string> = () => ({ code: 'the-code' }),
) {
  const opened: URL[] = [];
  const pages: { status: number; text: string }[] = [];
  const visits: Promise<boolean>[] = [];
  const visit = async (raw: string) => {
    const authorize = new URL(raw);
    opened.push(authorize);
    const callback = new URL(authorize.searchParams.get('redirect_uri') ?? '');
    const params = { state: authorize.searchParams.get('state') ?? '', ...answer(authorize) };
    for (const [k, v] of Object.entries(params)) callback.searchParams.set(k, v);
    const res = await fetch(callback);
    pages.push({ status: res.status, text: await res.text() });
    return true;
  };
  return {
    opened,
    pages,
    /** Settles once every page the browser opened has loaded. */
    loaded: () => Promise.all(visits),
    open: (raw: string) => {
      const v = visit(raw);
      visits.push(v);
      return v;
    },
  };
}

suite('MCP OAuth sign-in (#388): browser sign-in', () => {
  test('the fixed port and redirect URL', () => {
    assert.equal(SIGN_IN_PORT, 29170);
    assert.equal(REDIRECT_URI, 'http://localhost:29170/callback');
  });

  test('signs in: PKCE, state, code exchange; the tokens are kept and the server checked', async () => {
    const tokens = new McpOAuthTokens(secrets(), remote().fetchFn);
    const { fetchFn, bodies } = remote();
    const b = browser();
    const reports: string[] = [];
    const result = await signIn(
      SERVER,
      { tokens, fetchFn, openBrowser: b.open, port: 0, report: (m) => reports.push(m) },
      new AbortController().signal,
    );
    assert.deepEqual(result, { scopes: ['chat:write'] });
    assert.equal(await tokens.state(SERVER), 'signed-in');
    assert.equal(await tokens.accessToken(SERVER), 'at');
    const authorize = b.opened[0];
    assert.ok(authorize);
    assert.equal(authorize.searchParams.get('client_id'), 'client-1');
    assert.equal(authorize.searchParams.get('scope'), 'chat:write');
    assert.match(
      authorize.searchParams.get('redirect_uri') ?? '',
      /^http:\/\/localhost:\d+\/callback$/,
    );
    const exchange = bodies[0];
    assert.ok(exchange);
    assert.equal(exchange['code'], 'the-code');
    assert.equal(exchange['redirect_uri'], authorize.searchParams.get('redirect_uri'));
    assert.equal(exchange['client_secret'], undefined);
    assert.match(exchange['code_verifier'] ?? '', /^[A-Za-z0-9_-]{43}$/);
    await b.loaded();
    assert.equal(b.pages.at(0)?.status, 200);
    assert.match(b.pages.at(0)?.text ?? '', /Signed in/);
    assert.deepEqual(reports, [
      'Finding the sign-in page…',
      'Waiting for the sign-in in your browser…',
      'Completing the sign-in…',
    ]);
  });

  test("a refusal of the new token is a warning (Slack's 'App is not enabled'); the sign-in is kept", async () => {
    const message =
      'App is not enabled for Slack MCP server access. Please enable it here: https://api.slack.com/apps/A1/app-assistant';
    const { fetchFn } = remote({
      mcpAuthed: { status: 400, body: { error: { code: -32600, message } } },
    });
    const tokens = new McpOAuthTokens(secrets(), fetchFn);
    const result = await signIn(
      SERVER,
      { tokens, fetchFn, openBrowser: browser().open, port: 0 },
      new AbortController().signal,
    );
    assert.equal(result.warning, `mcp.example.com refused the new sign-in (HTTP 400): ${message}`);
    assert.equal(await tokens.state(SERVER), 'signed-in');
  });

  test('declined in the browser, an error, no code: nothing kept', async () => {
    const cases: [Record<string, string>, (e: unknown) => boolean][] = [
      [
        { error: 'access_denied' },
        (e) => e instanceof SignInCancelledError && e.message.includes('declined'),
      ],
      [
        { error: 'invalid_scope' },
        (e) => e instanceof OAuthError && e.message.includes('error: invalid_scope'),
      ],
      [{}, (e) => e instanceof OAuthError && e.message.includes('no code')],
    ];
    for (const [answer, check] of cases) {
      const { fetchFn } = remote();
      const tokens = new McpOAuthTokens(secrets(), fetchFn);
      await assert.rejects(
        signIn(
          SERVER,
          { tokens, fetchFn, openBrowser: browser(() => answer).open, port: 0 },
          new AbortController().signal,
        ),
        check,
      );
      assert.equal(await tokens.state(SERVER), 'needs-sign-in');
    }
  });

  test('a callback with another state is ignored; the sign-in waits on (and times out)', async () => {
    const { fetchFn } = remote();
    const tokens = new McpOAuthTokens(secrets(), fetchFn);
    const b = browser(() => ({ state: 'forged', code: 'x' }));
    await assert.rejects(
      signIn(
        SERVER,
        { tokens, fetchFn, openBrowser: b.open, port: 0, timeoutMs: 200 },
        new AbortController().signal,
      ),
      /No answer from the browser .* register http:\/\/localhost:29170\/callback/,
    );
    await b.loaded();
    assert.equal(b.pages.at(0)?.status, 400);
    assert.match(b.pages.at(0)?.text ?? '', /another or an older sign-in/);
  });

  test('cancel while waiting; cancelled before; the browser cannot open', async () => {
    const { fetchFn } = remote();
    const tokens = new McpOAuthTokens(secrets(), fetchFn);
    const ac = new AbortController();
    await assert.rejects(
      signIn(
        SERVER,
        {
          tokens,
          fetchFn,
          port: 0,
          openBrowser: () => {
            setTimeout(() => {
              ac.abort();
            }, 10);
            return Promise.resolve(true);
          },
        },
        ac.signal,
      ),
      SignInCancelledError,
    );
    await assert.rejects(
      signIn(
        SERVER,
        { tokens, fetchFn, port: 0, openBrowser: () => Promise.resolve(true) },
        ac.signal,
      ),
      SignInCancelledError,
    );
    await assert.rejects(
      signIn(
        SERVER,
        { tokens, fetchFn, port: 0, openBrowser: () => Promise.resolve(false) },
        new AbortController().signal,
      ),
      /Could not open the browser/,
    );
  });

  test('a busy port says so', async () => {
    const blocker = http.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const port = (blocker.address() as { port: number }).port;
    try {
      const { fetchFn } = remote();
      const tokens = new McpOAuthTokens(secrets(), fetchFn);
      await assert.rejects(
        signIn(
          SERVER,
          { tokens, fetchFn, port, openBrowser: () => Promise.resolve(true) },
          new AbortController().signal,
        ),
        new RegExp(`Port ${port} is in use by another program`),
      );
    } finally {
      blocker.close();
    }
  });

  test('checkServer: unreachable and non-JSON refusals', async () => {
    const down: OAuthFetch = () => Promise.reject(new Error('down'));
    assert.equal(
      await checkServer(down, MCP, 't'),
      'Could not reach mcp.example.com to check the sign-in.',
    );
    const html: OAuthFetch = () =>
      Promise.resolve({
        status: 403,
        headers: { get: () => null },
        text: () => Promise.resolve('<html>'),
      });
    assert.equal(
      await checkServer(html, MCP, 't'),
      'mcp.example.com refused the new sign-in (HTTP 403).',
    );
  });
});
