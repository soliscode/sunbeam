/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #388: the OAuth client side of an MCP sign-in, as the MCP authorization spec describes it, for a public client
 * (PKCE S256, a client ID the user registered, no client secret, no dynamic client registration):
 *
 * 1. Discovery: the MCP server answers an unauthenticated request with 401 and `WWW-Authenticate: Bearer
 *    resource_metadata="…"` (RFC 9728; else the well-known URL is tried), whose `authorization_servers[0]` gives the
 *    authorization server metadata (RFC 8414, then OpenID Connect discovery).
 * 2. The authorize URL, the code exchange and the refresh (RFC 6749, RFC 7636 PKCE, RFC 8707 `resource`).
 * 3. Revocation (RFC 7009) when the server advertises it.
 *
 * Slack's token endpoint answers `{ ok: false, error }` with HTTP 200 instead of an OAuth error; both are handled.
 * No VS Code API; `fetch` is injected. Tokens never appear in errors.
 */
import { createHash, randomBytes } from 'node:crypto';

/** The part of `fetch` this module uses. */
export type OAuthFetch = (
  url: string,
  init: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    /**
     * `'error'` for POSTs: a redirect must not carry a code, verifier or token to another URL. `'manual'` for metadata
     * GETs: a redirect (a server sending unknown paths to a login page) means "not here", and the next candidate
     * URL is tried.
     */
    redirect: 'error' | 'manual';
  },
) => Promise<OAuthResponse>;

/** The part of a fetch Response this module reads; `body` is streamed (and size-limited) when present. */
export interface OAuthResponse {
  status: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

/** How long one discovery, exchange, refresh or revocation request may take. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Largest metadata or token response read, in bytes. */
const MAX_RESPONSE_BYTES = 256 * 1024;

/** What a sign-in needs to know about a server, found by `discover`. */
export interface OAuthServerInfo {
  /** The protected resource (RFC 8707 `resource` parameter). */
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string | undefined;
}

/** Tokens as kept after an exchange or a refresh. */
export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string | undefined;
  /** Epoch ms; undefined when the server gave no `expires_in`. */
  expiresAt?: number | undefined;
  /** The scopes granted, as the server reported them (else the ones requested). */
  scopes: string[];
}

/**
 * A failed OAuth step. `reauthenticate` is true when only a new sign-in can help (the refresh token was rejected or
 * revoked), false for errors worth retrying or reporting (network, server error, unexpected answer).
 */
export class OAuthError extends Error {
  constructor(
    message: string,
    readonly reauthenticate = false,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

/** OAuth error codes after which only a new sign-in helps. */
const REAUTHENTICATE = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'invalid_refresh_token',
  'token_revoked',
  'token_expired',
  'invalid_auth',
  'account_inactive',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The URL when it is https, or http on a loopback host (local test servers); else undefined. */
export function secureUrl(raw: unknown): URL | undefined {
  const value = str(raw);
  let url: URL | undefined;
  try {
    url = value ? new URL(value) : undefined;
  } catch {
    return undefined;
  }
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return url && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
    ? url
    : undefined;
}

/** An https URL, or http on a loopback host (local test servers). */
function safeEndpoint(raw: unknown, what: string): string {
  const url = secureUrl(raw);
  if (!url) throw new OAuthError(`The server's ${what} is missing or not an https URL.`);
  return url.toString();
}

/**
 * Runs `run` with a signal that aborts after `ms`, and rejects with a `TimeoutError` at that moment even when `run`
 * ignores the signal: a fetch patched by the host (proxy lookup) has been seen to hang past its own abort (#388).
 */
export async function withDeadline<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new DOMException(`No answer within ${ms} ms.`, 'TimeoutError');
      abort.abort(err);
      reject(err);
    }, ms);
  });
  try {
    return await Promise.race([run(abort.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads a response body up to `max` bytes; the rest is cancelled and left out (a body that large is not metadata, a
 * token answer or an error message worth reading).
 */
export async function readLimited(res: OAuthResponse, max: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, max);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = max - size;
    size += value.byteLength;
    text += decoder.decode(value.byteLength > room ? value.subarray(0, room) : value, {
      stream: true,
    });
    if (size >= max) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return text + decoder.decode();
}

async function request(
  fetchFn: OAuthFetch,
  url: string,
  init: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    /** false: only the status and headers matter; the body is cancelled unread. */
    readBody?: boolean;
  },
): Promise<{ status: number; headers: { get(name: string): string | null }; text: string }> {
  try {
    return await withDeadline(REQUEST_TIMEOUT_MS, async (signal) => {
      const res = await fetchFn(url, {
        method: init.method,
        headers: { accept: 'application/json', ...init.headers },
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal,
        redirect: init.method === 'GET' ? 'manual' : 'error',
      });
      let text = '';
      if (init.readBody === false) await res.body?.cancel().catch(() => undefined);
      else text = await readLimited(res, MAX_RESPONSE_BYTES);
      return { status: res.status, headers: res.headers, text };
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new OAuthError(
      timedOut
        ? `${new URL(url).host} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s.`
        : `Could not reach ${new URL(url).host}.`,
    );
  }
}

function json(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

async function getJson(
  fetchFn: OAuthFetch,
  url: string,
): Promise<Record<string, unknown> | undefined> {
  const res = await request(fetchFn, url, { method: 'GET' });
  if (res.status !== 200) return undefined;
  const body = json(res.text);
  return isRecord(body) ? body : undefined;
}

/** `resource_metadata` from a `WWW-Authenticate: Bearer …` header. */
export function resourceMetadataUrl(wwwAuthenticate: string | null): string | undefined {
  return /resource_metadata="([^"]+)"/i.exec(wwwAuthenticate ?? '')?.[1];
}

/**
 * Well-known URLs: RFC 8414 / RFC 9728 put the suffix between the host and the path; OpenID Connect Discovery
 * (`appended`) puts it after the path. The host root comes last.
 */
function wellKnown(base: string, suffix: string, appended = false): string[] {
  const url = new URL(base);
  const path = url.pathname.replace(/\/$/, '');
  const urls = [`${url.origin}/.well-known/${suffix}${path}`];
  if (path && appended) urls.push(`${url.origin}${path}/.well-known/${suffix}`);
  if (path) urls.push(`${url.origin}/.well-known/${suffix}`);
  return urls;
}

/** Without a trailing slash, for comparing issuers and resources. */
const trimSlash = (u: string): string => u.replace(/\/+$/, '');

/**
 * Whether the protected resource `resource` covers the MCP server URL (RFC 9728 §3.3, §7.3): same origin, and the
 * server's path is the resource's path or below it. Stops another host from claiming a resource it does not serve.
 */
function covers(resource: string, serverUrl: URL): boolean {
  const r = secureUrl(resource);
  if (r?.origin !== serverUrl.origin) return false;
  const base = trimSlash(r.pathname);
  const path = serverUrl.pathname;
  return !base || path === base || path.startsWith(`${base}/`);
}

/**
 * Finds the authorization server of an MCP server: an unauthenticated `initialize` to get the 401 challenge, its
 * resource metadata, then the authorization server metadata. Throws an `OAuthError` saying what is missing.
 */
export async function discover(serverUrl: string, fetchFn: OAuthFetch): Promise<OAuthServerInfo> {
  const server = secureUrl(serverUrl);
  if (!server)
    throw new OAuthError(
      'The MCP server URL must be an https URL (or http on localhost) to sign in: a token sent over http can be read on the way.',
    );
  const probe = await request(fetchFn, serverUrl, {
    readBody: false,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'sunbeam', version: '0' },
      },
    }),
  });
  if (probe.status !== 401)
    throw new OAuthError(
      `${new URL(serverUrl).host} did not ask for a sign-in (HTTP ${probe.status}); remove the Client ID if it needs none.`,
    );
  const candidates = [
    resourceMetadataUrl(probe.headers.get('www-authenticate')),
    ...wellKnown(serverUrl, 'oauth-protected-resource'),
  ].filter((u): u is string => !!u);
  let resourceMeta: Record<string, unknown> | undefined;
  for (const url of candidates) {
    resourceMeta = await getJson(fetchFn, safeEndpoint(url, 'resource metadata URL'));
    if (resourceMeta) break;
  }
  const servers = resourceMeta?.['authorization_servers'];
  const issuer = Array.isArray(servers) ? str(servers[0]) : undefined;
  if (!resourceMeta || !issuer)
    throw new OAuthError(
      `${new URL(serverUrl).host} has no OAuth resource metadata naming an authorization server.`,
    );
  // RFC 9728 §2: `resource` is required; without it there is nothing to check the server against.
  const resource = str(resourceMeta['resource']);
  if (!resource)
    throw new OAuthError(
      `${server.host}'s OAuth resource metadata names no resource; not signing in.`,
    );
  if (!covers(resource, server))
    throw new OAuthError(
      `${server.host} claims to be the protected resource ${resource}, which it is not; not signing in.`,
    );
  let asMeta: Record<string, unknown> | undefined;
  for (const url of [
    ...wellKnown(safeEndpoint(issuer, 'authorization server'), 'oauth-authorization-server'),
    ...wellKnown(issuer, 'openid-configuration', true),
  ]) {
    const meta = await getJson(fetchFn, url);
    // RFC 8414 §3.3: metadata naming another issuer is not this server's (a shared host, another tenant).
    if (meta && trimSlash(str(meta['issuer']) ?? '') === trimSlash(issuer)) {
      asMeta = meta;
      break;
    }
  }
  if (!asMeta)
    throw new OAuthError(
      `No authorization server metadata for the issuer ${issuer} found at ${new URL(issuer).host}.`,
    );
  const methods = asMeta['code_challenge_methods_supported'];
  if (Array.isArray(methods) && !methods.includes('S256'))
    throw new OAuthError(
      `${new URL(issuer).host} does not support PKCE (S256), which Sunbeam needs.`,
    );
  return {
    resource,
    issuer,
    authorizationEndpoint: safeEndpoint(asMeta['authorization_endpoint'], 'authorization endpoint'),
    tokenEndpoint: safeEndpoint(asMeta['token_endpoint'], 'token endpoint'),
    // Optional: absent, null and "" all mean none.
    ...(asMeta['revocation_endpoint'] !== undefined &&
    asMeta['revocation_endpoint'] !== null &&
    asMeta['revocation_endpoint'] !== ''
      ? { revocationEndpoint: safeEndpoint(asMeta['revocation_endpoint'], 'revocation endpoint') }
      : {}),
  };
}

/** A PKCE pair (RFC 7636): a random verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** A random `state` value for the authorize request. */
export function newState(): string {
  return randomBytes(16).toString('base64url');
}

export interface AuthorizeParams {
  clientId: string;
  scopes: readonly string[];
  redirectUri: string;
  challenge: string;
  state: string;
}

/** The URL the browser opens to sign in. */
export function authorizeUrl(info: OAuthServerInfo, p: AuthorizeParams): string {
  const url = new URL(info.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', p.clientId);
  url.searchParams.set('redirect_uri', p.redirectUri);
  url.searchParams.set('code_challenge', p.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', p.state);
  url.searchParams.set('resource', info.resource);
  if (p.scopes.length) url.searchParams.set('scope', p.scopes.join(' '));
  return url.toString();
}

/** A token response as `OAuthTokens`, or the error it carries. `previous` fills in what a refresh leaves out. */
export function parseTokenResponse(
  status: number,
  text: string,
  requested: readonly string[],
  now: number,
  previous?: OAuthTokens,
): OAuthTokens {
  const body = json(text);
  if (!isRecord(body))
    throw new OAuthError(`The token endpoint answered HTTP ${status} without JSON.`);
  // Slack: HTTP 200 with `ok: false`; OAuth: HTTP 400/401 with `error`.
  const error = str(body['error']);
  if (error || body['ok'] === false || status < 200 || status >= 300) {
    const code = error ?? `http_${status}`;
    const detail = str(body['error_description']);
    throw new OAuthError(
      `The sign-in was refused: ${code}${detail ? ` (${detail})` : ''}.`,
      REAUTHENTICATE.has(code),
      code,
    );
  }
  // Slack's oauth.v2.access nests user tokens under `authed_user`; oauth.v2.user.access and OAuth put them on top.
  const user = isRecord(body['authed_user']) ? body['authed_user'] : undefined;
  const source = str(body['access_token']) ? body : (user ?? body);
  const accessToken = str(source['access_token']);
  if (!accessToken) throw new OAuthError('The token endpoint answered without an access token.');
  const expiresIn = source['expires_in'];
  const scope = str(source['scope']);
  return {
    accessToken,
    refreshToken: str(source['refresh_token']) ?? previous?.refreshToken,
    expiresAt: typeof expiresIn === 'number' && expiresIn > 0 ? now + expiresIn * 1000 : undefined,
    scopes: scope ? scope.split(/[\s,]+/).filter(Boolean) : [...(previous?.scopes ?? requested)],
  };
}

async function tokenRequest(
  fetchFn: OAuthFetch,
  info: OAuthServerInfo,
  params: Record<string, string>,
  requested: readonly string[],
  now: () => number,
  previous?: OAuthTokens,
): Promise<OAuthTokens> {
  const res = await request(fetchFn, info.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, resource: info.resource }).toString(),
  });
  return parseTokenResponse(res.status, res.text, requested, now(), previous);
}

/** Exchanges the authorization code (PKCE, no client secret). */
export function exchangeCode(
  fetchFn: OAuthFetch,
  info: OAuthServerInfo,
  p: {
    clientId: string;
    code: string;
    verifier: string;
    redirectUri: string;
    scopes: readonly string[];
  },
  now: () => number = Date.now,
): Promise<OAuthTokens> {
  return tokenRequest(
    fetchFn,
    info,
    {
      grant_type: 'authorization_code',
      client_id: p.clientId,
      code: p.code,
      code_verifier: p.verifier,
      redirect_uri: p.redirectUri,
    },
    p.scopes,
    now,
  );
}

/** Gets a new access token with the refresh token (no client secret). A rotated refresh token replaces the old one. */
export function refreshTokens(
  fetchFn: OAuthFetch,
  info: OAuthServerInfo,
  clientId: string,
  tokens: OAuthTokens,
  now: () => number = Date.now,
): Promise<OAuthTokens> {
  if (!tokens.refreshToken)
    return Promise.reject(new OAuthError('The sign-in has expired and cannot be renewed.', true));
  return tokenRequest(
    fetchFn,
    info,
    { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refreshToken },
    tokens.scopes,
    now,
    tokens,
  );
}

/** Revokes the refresh token (else the access token) when the server has a revocation endpoint. Best effort. */
export async function revokeTokens(
  fetchFn: OAuthFetch,
  info: OAuthServerInfo,
  clientId: string,
  tokens: OAuthTokens,
): Promise<boolean> {
  if (!info.revocationEndpoint) return false;
  const [token, hint] = tokens.refreshToken
    ? [tokens.refreshToken, 'refresh_token']
    : [tokens.accessToken, 'access_token'];
  try {
    const res = await request(fetchFn, info.revocationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, token_type_hint: hint, client_id: clientId }).toString(),
    });
    return res.status === 200;
  } catch {
    return false;
  }
}
