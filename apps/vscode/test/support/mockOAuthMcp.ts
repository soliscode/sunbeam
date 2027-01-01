/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #388: a scriptable MCP server protected by OAuth, on 127.0.0.1, for tests of the MCP sign-in. It plays the
 * resource server and the authorization server, like Slack's (`mcp.slack.com` is both):
 *
 * - `POST /mcp` without a valid token: 401 with `WWW-Authenticate: Bearer resource_metadata=…`. With one:
 *   `initialize` (hands out an `Mcp-Session-Id`), `tools/list` (one tool), `tools/call` (echo), and 202 for
 *   notifications. `refuseApp` answers like Slack does for an app without MCP access.
 * - `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-authorization-server`.
 * - `GET /authorize`: approves at once, redirecting to `redirect_uri` with a code (or `error=access_denied` when
 *   `deny` is set). PKCE S256 is required.
 * - `POST /token`: `authorization_code` (checks client ID, redirect URI and the PKCE verifier; no client secret) and
 *   `refresh_token` (rotating). `expiresIn` sets the access token lifetime.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { type AddressInfo } from 'node:net';

export interface MockOAuthMcpOptions {
  clientId: string;
  /** Access token lifetime in seconds. */
  expiresIn?: number;
}

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: string;
}

export class MockOAuthMcp {
  private server: http.Server | undefined;
  private port = 0;
  private readonly codes = new Map<string, Grant>();
  private readonly access = new Set<string>();
  private readonly refresh = new Map<string, string>();
  /** Requests seen, `METHOD path` (and the JSON-RPC method for /mcp). */
  readonly log: string[] = [];
  /** Authorization headers the MCP endpoint received. */
  readonly bearers: string[] = [];
  deny = false;
  refuseApp = false;
  /** Every refresh is refused (`invalid_refresh_token`). */
  refuseRefresh = false;
  expiresIn: number;

  constructor(private readonly o: MockOAuthMcpOptions) {
    this.expiresIn = o.expiresIn ?? 3600;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get mcpUrl(): string {
    return `${this.origin}/mcp`;
  }

  /** Revokes every access token (refresh tokens stay valid). */
  revokeAccessTokens(): void {
    this.access.clear();
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((resolve) => {
      s.close(() => {
        resolve();
      });
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin);
    const chunks: Buffer[] = [];
    for await (const c of req as AsyncIterable<Buffer>) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end(JSON.stringify(value));
    };
    const route = `${req.method ?? ''} ${url.pathname}`;
    switch (route) {
      case 'GET /.well-known/oauth-protected-resource':
        this.log.push(route);
        json(200, { resource: this.origin, authorization_servers: [this.origin] });
        return;
      case 'GET /.well-known/oauth-authorization-server':
        this.log.push(route);
        json(200, {
          issuer: this.origin,
          authorization_endpoint: `${this.origin}/authorize`,
          token_endpoint: `${this.origin}/token`,
          code_challenge_methods_supported: ['S256'],
        });
        return;
      case 'GET /authorize':
        this.log.push(route);
        this.authorize(url, res);
        return;
      case 'POST /token':
        this.log.push(`${route} ${new URLSearchParams(body).get('grant_type') ?? ''}`);
        this.token(new URLSearchParams(body), json);
        return;
      case 'POST /mcp':
      case 'GET /mcp':
      case 'DELETE /mcp':
        this.mcp(req, body, json, res);
        return;
      default:
        res.writeHead(404).end();
    }
  }

  private authorize(url: URL, res: http.ServerResponse): void {
    const p = url.searchParams;
    const redirect = p.get('redirect_uri') ?? '';
    const target = new URL(redirect);
    const state = p.get('state') ?? '';
    if (
      p.get('client_id') !== this.o.clientId ||
      p.get('response_type') !== 'code' ||
      p.get('code_challenge_method') !== 'S256' ||
      !p.get('code_challenge')
    ) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('bad authorize request');
      return;
    }
    target.searchParams.set('state', state);
    if (this.deny) target.searchParams.set('error', 'access_denied');
    else {
      const code = randomBytes(12).toString('hex');
      this.codes.set(code, {
        clientId: this.o.clientId,
        redirectUri: redirect,
        challenge: p.get('code_challenge') ?? '',
        scope: p.get('scope') ?? '',
      });
      target.searchParams.set('code', code);
    }
    res.writeHead(302, { location: target.toString() }).end();
  }

  private issue(scope: string): Record<string, unknown> {
    const accessToken = `mock-at-${randomBytes(8).toString('hex')}`;
    const refreshToken = `mock-rt-${randomBytes(8).toString('hex')}`;
    this.access.add(accessToken);
    this.refresh.set(refreshToken, scope);
    return {
      ok: true,
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expires_in: this.expiresIn,
      scope,
    };
  }

  private token(p: URLSearchParams, json: (s: number, v: unknown) => void): void {
    if (p.get('client_secret')) {
      json(400, { error: 'invalid_request', error_description: 'public client: no secret' });
      return;
    }
    if (p.get('grant_type') === 'authorization_code') {
      const grant = this.codes.get(p.get('code') ?? '');
      this.codes.delete(p.get('code') ?? '');
      const verifier = p.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const valid =
        grant?.clientId === p.get('client_id') &&
        grant.redirectUri === p.get('redirect_uri') &&
        grant.challenge === challenge;
      if (!valid) {
        // Slack-style refusal: HTTP 200 with ok false.
        json(200, { ok: false, error: 'invalid_code' });
        return;
      }
      json(200, this.issue(grant.scope));
      return;
    }
    if (p.get('grant_type') === 'refresh_token') {
      const old = p.get('refresh_token') ?? '';
      const scope = this.refresh.get(old);
      if (this.refuseRefresh || scope === undefined || p.get('client_id') !== this.o.clientId) {
        json(200, { ok: false, error: 'invalid_refresh_token' });
        return;
      }
      this.refresh.delete(old);
      json(200, this.issue(scope));
      return;
    }
    json(400, { error: 'unsupported_grant_type' });
  }

  private mcp(
    req: http.IncomingMessage,
    body: string,
    json: (s: number, v: unknown, h?: Record<string, string>) => void,
    res: http.ServerResponse,
  ): void {
    const auth = req.headers.authorization ?? '';
    this.bearers.push(auth);
    const token = /^Bearer (.+)$/.exec(auth)?.[1] ?? '';
    let message: { id?: unknown; method?: string; params?: { arguments?: unknown } } = {};
    try {
      message = JSON.parse(body || '{}') as typeof message;
    } catch {
      // Not JSON.
    }
    this.log.push(`${req.method ?? ''} /mcp ${message.method ?? ''}`.trim());
    if (!this.access.has(token)) {
      json(
        401,
        { error: 'invalid_token' },
        {
          'www-authenticate': `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource"`,
        },
      );
      return;
    }
    if (this.refuseApp) {
      json(400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'App is not enabled for MCP server access.' },
      });
      return;
    }
    if (req.method !== 'POST' || message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'Mock OAuth MCP', version: '1.0.0' },
          }
        : message.method === 'tools/list'
          ? {
              tools: [
                { name: 'echo', description: 'Echoes its text', inputSchema: { type: 'object' } },
              ],
            }
          : message.method === 'tools/call'
            ? { content: [{ type: 'text', text: JSON.stringify(message.params?.arguments ?? {}) }] }
            : {};
    json(
      200,
      { jsonrpc: '2.0', id: message.id, result },
      message.method === 'initialize' ? { 'mcp-session-id': 'mock-session' } : {},
    );
  }
}

/** A browser that follows the authorize URL's redirect to the callback, as a user approving at once would. */
export async function followSignIn(authorizeUrl: string): Promise<boolean> {
  const first = await fetch(authorizeUrl, { redirect: 'manual' });
  const location = first.headers.get('location');
  if (!location) return false;
  const back = await fetch(location);
  await back.text();
  return true;
}
