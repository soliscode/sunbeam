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

/** Whether two records hold the same tokens (so nothing replaced the one a refresh started from). */
const sameTokens = (a: OAuthTokens, b: OAuthTokens): boolean =>
  a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;

export class McpOAuthTokens {
  /** Running refreshes per key, with the tokens they replace: only callers refreshing those tokens join one. */
  private readonly refreshing = new Map<string, { from: string; promise: Promise<string> }>();
  /** Writes per key run one at a time (sign-in, sign-out, expiry, a refresh's result). */
  private readonly writes = new Map<string, Promise<unknown>>();
  /** What this store last wrote per key (`null`: deleted), to tell its own writes from other windows'. */
  private readonly written = new Map<string, string | null>();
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

  /** The server a SecretStorage key belongs to (scopes unknown: empty), or undefined for a foreign key. */
  private static serverOf(secretKey: string): OAuthServerKey | undefined {
    if (!McpOAuthTokens.owns(secretKey)) return undefined;
    try {
      const v: unknown = JSON.parse(secretKey.slice(KEY_PREFIX.length));
      if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string')
        return { url: v[0], clientId: v[1], scopes: [] };
    } catch {
      // Not ours after all.
    }
    return undefined;
  }

  /** Called after a sign-in, sign-out or expiry of the server (`undefined`: not known which). */
  onDidChange(listener: (key: OAuthServerKey | undefined) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /**
   * SecretStorage reported a change of `secretKey` (it does for this window's own writes too): tells listeners when
   * the value is not the one this store wrote last, that is, another window changed the sign-in.
   */
  async changedElsewhere(secretKey: string): Promise<void> {
    const server = McpOAuthTokens.serverOf(secretKey);
    if (!server) return;
    const value = (await this.secrets.get(secretKey)) ?? null;
    if (this.written.has(secretKey) && this.written.get(secretKey) === value) return;
    this.written.delete(secretKey);
    this.changed(server);
  }

  private changed(key: OAuthServerKey): void {
    for (const l of this.listeners) l(key);
  }

  /** Runs `fn` after the key's earlier writes finished. */
  private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = this.writes.get(key) ?? Promise.resolve();
    const run = before.then(fn, fn);
    const settled = run.catch(() => undefined);
    this.writes.set(key, settled);
    void settled.then(() => {
      if (this.writes.get(key) === settled) this.writes.delete(key);
    });
    return run;
  }

  private async write(key: string, record: StoredSignIn | undefined): Promise<void> {
    const value = record ? JSON.stringify(record) : null;
    this.written.set(key, value);
    if (value === null) await this.secrets.delete(key);
    else await this.secrets.store(key, value);
  }

  private async read(server: OAuthServerKey): Promise<StoredSignIn | undefined> {
    return parseStored(await this.secrets.get(McpOAuthTokens.keyOf(server)));
  }

  /** Whether sessions can get the server now. */
  async state(server: OAuthServerKey): Promise<SignInState> {
    return (await this.needsSignInReason(server)) ? 'needs-sign-in' : 'signed-in';
  }

  /** Why a server needs a sign-in (for "not sent" reasons and notifications). */
  async needsSignInReason(server: OAuthServerKey): Promise<string | undefined> {
    return this.reasonOf(await this.read(server), server);
  }

  private reasonOf(stored: StoredSignIn | undefined, server: OAuthServerKey): string | undefined {
    if (!stored) return 'needs sign-in';
    if (stored.expired) return 'sign-in expired';
    if (!sameScopes(stored.requested, server.scopes)) return 'scopes changed: sign in again';
    return undefined;
  }

  /** Keeps the tokens of a completed sign-in. */
  async save(server: OAuthServerKey, info: OAuthServerInfo, tokens: OAuthTokens): Promise<void> {
    const key = McpOAuthTokens.keyOf(server);
    await this.locked(key, () => this.write(key, { requested: [...server.scopes], info, tokens }));
    this.changed(server);
  }

  /** Forgets the tokens, revoking them first when the server can. Returns whether they were revoked there. */
  async signOut(server: OAuthServerKey): Promise<boolean> {
    const key = McpOAuthTokens.keyOf(server);
    const stored = await this.locked(key, async () => {
      const before = await this.read(server);
      await this.write(key, undefined);
      return before;
    });
    this.changed(server);
    return stored ? revokeTokens(this.fetchFn, stored.info, server.clientId, stored.tokens) : false;
  }

  /**
   * Marks the sign-in as expired: the server refused even a freshly refreshed token. Only when `rejected` is still
   * the stored access token: a newer one (another refresh, a new sign-in) is left alone.
   */
  async expire(server: OAuthServerKey, rejected: string): Promise<boolean> {
    const key = McpOAuthTokens.keyOf(server);
    const marked = await this.locked(key, async () => {
      const stored = await this.read(server);
      if (!stored || stored.expired || stored.tokens.accessToken !== rejected) return false;
      await this.write(key, { ...stored, expired: true });
      return true;
    });
    if (marked) this.changed(server);
    return marked;
  }

  /**
   * A valid access token for the server, refreshed first when it expires within a minute, or when it is `rejected`
   * (the server refused it). A `rejected` token other than the stored one was replaced already: the stored one is
   * used while it has not expired, even inside the refresh margin (short-lived tokens are not rotated again).
   * Throws `NeedsSignInError` when only a new sign-in helps, `OAuthError` for other failures (network, server
   * errors), which leave the sign-in as it is.
   */
  async accessToken(server: OAuthServerKey, rejected?: string): Promise<string> {
    const stored = await this.read(server);
    const reason = this.reasonOf(stored, server);
    if (!stored || reason) throw new NeedsSignInError(reason ?? 'needs sign-in');
    const { tokens } = stored;
    const left = tokens.expiresAt === undefined ? Infinity : tokens.expiresAt - this.now();
    if (
      rejected === undefined
        ? left > REFRESH_MARGIN_MS
        : rejected !== tokens.accessToken && left > 0
    )
      return tokens.accessToken;
    const key = McpOAuthTokens.keyOf(server);
    // Callers join a refresh of the same tokens only: a record with the same access token but another refresh token
    // is another generation (and `refresh` retrying against it must not wait on itself).
    const generation = JSON.stringify([tokens.accessToken, tokens.refreshToken ?? null]);
    const running = this.refreshing.get(key);
    if (running?.from === generation) return running.promise;
    const promise = this.refresh(server, stored).finally(() => {
      if (this.refreshing.get(key)?.promise === promise) this.refreshing.delete(key);
    });
    this.refreshing.set(key, { from: generation, promise });
    return promise;
  }

  /** Refreshes `stored`'s tokens; the result is kept only when nothing replaced or removed the record meanwhile. */
  private async refresh(server: OAuthServerKey, stored: StoredSignIn): Promise<string> {
    const key = McpOAuthTokens.keyOf(server);
    const { tokens } = stored;
    // undefined: the refresh was refused, only a new sign-in helps.
    let next: OAuthTokens | undefined;
    try {
      next = await refreshTokens(this.fetchFn, stored.info, server.clientId, tokens, this.now);
    } catch (err) {
      if (!(err instanceof OAuthError) || !err.reauthenticate) throw err;
    }
    type Outcome =
      | { kind: 'token'; token: string; recovered: boolean }
      | { kind: 'retry' }
      | { kind: 'gone' }
      | { kind: 'expired'; marked: boolean };
    const outcome = await this.locked(key, async (): Promise<Outcome> => {
      const current = await this.read(server);
      // Signed out meanwhile: the new tokens are not written back (and are revoked below).
      if (!current) return { kind: 'gone' };
      // A new sign-in, or another window's refresh (refresh tokens rotate): use that record instead.
      if (!sameTokens(current.tokens, tokens)) return { kind: 'retry' };
      if (next) {
        // Also over an expiry mark: another window's refresh of these same tokens was refused (the refresh token
        // rotated under it), and these new tokens are the valid ones.
        await this.write(key, { ...current, tokens: next, expired: undefined });
        return { kind: 'token', token: next.accessToken, recovered: current.expired === true };
      }
      if (current.expired) return { kind: 'expired', marked: false };
      await this.write(key, { ...current, expired: true });
      return { kind: 'expired', marked: true };
    });
    switch (outcome.kind) {
      case 'token':
        if (outcome.recovered) this.changed(server);
        return outcome.token;
      case 'retry':
        return this.accessToken(server);
      case 'gone':
        // Sunbeam keeps no copy of them, so they could not be revoked at a later Sign Out.
        if (next) await revokeTokens(this.fetchFn, stored.info, server.clientId, next);
        throw new NeedsSignInError('needs sign-in');
      case 'expired':
        if (outcome.marked) this.changed(server);
        throw new NeedsSignInError('sign-in expired');
    }
  }
}
