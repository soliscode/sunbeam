/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #388: the tokens of MCP servers that sign in with OAuth, kept in VS Code `SecretStorage` (injected) by server URL
 * and client ID: one sign-in per machine, shared by every window. Each record keeps the endpoints it was issued by,
 * so a refresh needs no new discovery.
 *
 * `accessToken` hands out a token that is valid for at least another minute, refreshing first when needed (one
 * refresh at a time per server; refresh tokens rotate, so another window may have refreshed already: on a rejected
 * refresh the store is read again before giving up). When only a new sign-in can help, the record is marked as
 * needing one and `NeedsSignInError` is thrown. No VS Code API.
 */
import {
  OAuthError,
  type OAuthFetch,
  type OAuthServerInfo,
  type OAuthTokens,
  refreshTokens,
  revokeTokens,
} from './oauthClient';

/** The part of `vscode.SecretStorage` used here. */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/** A server that signs in: its URL as configured (expanded) and its `oauth` fields. */
export interface OAuthServerKey {
  url: string;
  clientId: string;
  scopes: readonly string[];
}

/** What is stored per server. */
interface StoredSignIn {
  /** The scopes asked for at sign-in: a change of the configured scopes needs a new sign-in. */
  requested: string[];
  info: OAuthServerInfo;
  tokens: OAuthTokens;
  /** Set when a refresh was refused: the tokens are kept for Sign Out to revoke, but not used. */
  expired?: boolean | undefined;
}

export type SignInState = 'signed-in' | 'needs-sign-in';

/** Thrown when a server has no usable sign-in; `reason` says why, for the user. */
export class NeedsSignInError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'NeedsSignInError';
  }
}

/** A token is refreshed when it expires within this time. */
const REFRESH_MARGIN_MS = 60_000;
const KEY_PREFIX = 'sunbeam.mcpOAuth:';

function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((s) => y.has(s));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** A stored record, or undefined when it is missing or not in the expected shape. */
function parseStored(text: string | undefined): StoredSignIn | undefined {
  if (!text) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(v) || !isRecord(v['info']) || !isRecord(v['tokens'])) return undefined;
  const t = v['tokens'];
  const i = v['info'];
  if (
    typeof t['accessToken'] !== 'string' ||
    !Array.isArray(t['scopes']) ||
    typeof i['tokenEndpoint'] !== 'string' ||
    typeof i['resource'] !== 'string' ||
    !Array.isArray(v['requested'])
  )
    return undefined;
  return v as unknown as StoredSignIn;
}

export class McpOAuthTokens {
  private readonly refreshing = new Map<string, Promise<string>>();
  private readonly listeners = new Set<(key: OAuthServerKey | undefined) => void>();

  constructor(
    private readonly secrets: SecretStore,
    private readonly fetchFn: OAuthFetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The SecretStorage key of a server: URL and client ID (a new client ID or URL is a new sign-in). */
  static keyOf(server: Pick<OAuthServerKey, 'url' | 'clientId'>): string {
    return `${KEY_PREFIX}${JSON.stringify([server.url, server.clientId])}`;
  }

  /** Whether a SecretStorage key belongs to this store (for `onDidChange` from other windows). */
  static owns(secretKey: string): boolean {
    return secretKey.startsWith(KEY_PREFIX);
  }

  /** Called after a sign-in, sign-out or expiry here (`undefined`: changed in another window). */
  onDidChange(listener: (key: OAuthServerKey | undefined) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Tells listeners that another window changed a sign-in. */
  changedElsewhere(): void {
    for (const l of this.listeners) l(undefined);
  }

  private changed(key: OAuthServerKey): void {
    for (const l of this.listeners) l(key);
  }

  private async read(server: OAuthServerKey): Promise<StoredSignIn | undefined> {
    return parseStored(await this.secrets.get(McpOAuthTokens.keyOf(server)));
  }

  /** Whether sessions can get the server now. */
  async state(server: OAuthServerKey): Promise<SignInState> {
    const stored = await this.read(server);
    return stored && !stored.expired && sameScopes(stored.requested, server.scopes)
      ? 'signed-in'
      : 'needs-sign-in';
  }

  /** Why a server needs a sign-in (for "not sent" reasons and notifications). */
  async needsSignInReason(server: OAuthServerKey): Promise<string | undefined> {
    const stored = await this.read(server);
    if (!stored) return 'needs sign-in';
    if (stored.expired) return 'sign-in expired';
    if (!sameScopes(stored.requested, server.scopes)) return 'scopes changed: sign in again';
    return undefined;
  }

  /** Keeps the tokens of a completed sign-in. */
  async save(server: OAuthServerKey, info: OAuthServerInfo, tokens: OAuthTokens): Promise<void> {
    const record: StoredSignIn = { requested: [...server.scopes], info, tokens };
    await this.secrets.store(McpOAuthTokens.keyOf(server), JSON.stringify(record));
    this.changed(server);
  }

  /** Forgets the tokens, revoking them first when the server can. Returns whether they were revoked there. */
  async signOut(server: OAuthServerKey): Promise<boolean> {
    const stored = await this.read(server);
    await this.secrets.delete(McpOAuthTokens.keyOf(server));
    this.changed(server);
    return stored ? revokeTokens(this.fetchFn, stored.info, server.clientId, stored.tokens) : false;
  }

  /** Marks the sign-in as expired: the server refused even a freshly refreshed token. */
  async expire(server: OAuthServerKey): Promise<void> {
    const stored = await this.read(server);
    if (!stored || stored.expired) return;
    await this.secrets.store(
      McpOAuthTokens.keyOf(server),
      JSON.stringify({ ...stored, expired: true }),
    );
    this.changed(server);
  }

  /**
   * A valid access token for the server, refreshed first when it expires within a minute (or `force`: the server
   * refused the current one). Throws `NeedsSignInError` when only a new sign-in helps, `OAuthError` for other
   * failures (network, server errors), which leave the sign-in as it is.
   */
  accessToken(server: OAuthServerKey, force = false): Promise<string> {
    const key = McpOAuthTokens.keyOf(server);
    const running = this.refreshing.get(key);
    if (running) return running;
    const p = this.validToken(server, force).finally(() => this.refreshing.delete(key));
    this.refreshing.set(key, p);
    return p;
  }

  private async validToken(server: OAuthServerKey, force: boolean): Promise<string> {
    const stored = await this.read(server);
    const reason = await this.needsSignInReason(server);
    if (!stored || reason) throw new NeedsSignInError(reason ?? 'needs sign-in');
    const { tokens } = stored;
    const fresh =
      tokens.expiresAt === undefined || tokens.expiresAt - this.now() > REFRESH_MARGIN_MS;
    if (fresh && !force) return tokens.accessToken;
    try {
      const next = await refreshTokens(
        this.fetchFn,
        stored.info,
        server.clientId,
        tokens,
        this.now,
      );
      await this.secrets.store(
        McpOAuthTokens.keyOf(server),
        JSON.stringify({ ...stored, tokens: next }),
      );
      return next.accessToken;
    } catch (err) {
      if (!(err instanceof OAuthError) || !err.reauthenticate) throw err;
      // Another window may have refreshed (and so rotated the refresh token) meanwhile.
      const again = await this.read(server);
      if (again && !again.expired && again.tokens.refreshToken !== tokens.refreshToken) {
        const t = again.tokens;
        if (t.expiresAt === undefined || t.expiresAt - this.now() > REFRESH_MARGIN_MS)
          return t.accessToken;
      }
      await this.secrets.store(
        McpOAuthTokens.keyOf(server),
        JSON.stringify({ ...stored, expired: true }),
      );
      this.changed(server);
      throw new NeedsSignInError('sign-in expired');
    }
  }
}
