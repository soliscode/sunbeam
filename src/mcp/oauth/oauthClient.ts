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
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** How long one discovery, exchange, refresh or revocation request may take. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Largest metadata or token response read. */
const MAX_RESPONSE_CHARS = 256 * 1024;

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

/** An https URL, or http on a loopback host (local test servers). */
function safeEndpoint(raw: unknown, what: string): string {
  const value = str(raw);
  let url: URL | undefined;
  try {
    url = value ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  const loopback = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)))
    throw new OAuthError(`The server's ${what} is missing or not an https URL.`);
  return url.toString();
}

async function request(
  fetchFn: OAuthFetch,
  url: string,
  init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: { get(name: string): string | null }; text: string }> {
  let res: Awaited<ReturnType<OAuthFetch>>;
  try {
    res = await fetchFn(url, {
      method: init.method,
      headers: { accept: 'application/json', ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new OAuthError(
      timedOut
        ? `${new URL(url).host} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s.`
        : `Could not reach ${new URL(url).host}.`,
    );
  }
  const text = (await res.text()).slice(0, MAX_RESPONSE_CHARS);
  return { status: res.status, headers: res.headers, text };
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

/** RFC 8414 / RFC 9728 well-known URLs: the suffix goes between the host and the path. */
function wellKnown(base: string, suffix: string): string[] {
  const url = new URL(base);
  const path = url.pathname.replace(/\/$/, '');
  const urls = [`${url.origin}/.well-known/${suffix}${path}`];
  if (path) urls.push(`${url.origin}/.well-known/${suffix}`);
  return urls;
}

/**
 * Finds the authorization server of an MCP server: an unauthenticated `initialize` to get the 401 challenge, its
 * resource metadata, then the authorization server metadata. Throws an `OAuthError` saying what is missing.
 */
export async function discover(serverUrl: string, fetchFn: OAuthFetch): Promise<OAuthServerInfo> {
  const probe = await request(fetchFn, serverUrl, {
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
  const resource = str(resourceMeta['resource']) ?? serverUrl;
  let asMeta: Record<string, unknown> | undefined;
  for (const url of [
    ...wellKnown(safeEndpoint(issuer, 'authorization server'), 'oauth-authorization-server'),
    ...wellKnown(issuer, 'openid-configuration'),
  ]) {
    asMeta = await getJson(fetchFn, url);
    if (asMeta) break;
  }
  if (!asMeta)
    throw new OAuthError(`No authorization server metadata found at ${new URL(issuer).host}.`);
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
    ...(asMeta['revocation_endpoint'] !== undefined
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
