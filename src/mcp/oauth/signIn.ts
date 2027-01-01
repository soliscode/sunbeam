/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #388: the browser sign-in of an MCP server. Sunbeam listens on `localhost:29170` (one fixed port, user decision; the
 * Redirect URL every team registers in its app) only while a sign-in runs, opens the authorize URL in the browser,
 * takes the code from the callback (checking `state`), exchanges it with the PKCE verifier and keeps the tokens. Then
 * it calls the server once with the new token, so a refusal (Slack: "App is not enabled for Slack MCP server access")
 * shows at sign-in instead of in a session. No VS Code API: the browser opener and cancellation are injected.
 */
import http from 'node:http';
import type { McpOAuthTokens, OAuthServerKey } from './McpOAuthTokens';
import {
  authorizeUrl,
  discover,
  exchangeCode,
  newState,
  OAuthError,
  type OAuthFetch,
  pkcePair,
  readLimited,
  withDeadline,
} from './oauthClient';

/** The fixed sign-in port (#388, user decision): not VS Code's own 33418, below the ephemeral port ranges. */
export const SIGN_IN_PORT = 29170;
/** The Redirect URL to register in the OAuth app (Slack: OAuth & Permissions → Redirect URLs). */
const redirectUriFor = (port: number) => `http://localhost:${port}/callback`;
export const REDIRECT_URI = redirectUriFor(SIGN_IN_PORT);
/** How long the browser step may take. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export interface SignInDeps {
  tokens: McpOAuthTokens;
  fetchFn: OAuthFetch;
  /** Opens the URL in the user's browser (`vscode.env.openExternal`); false when it could not. */
  openBrowser(url: string): PromiseLike<boolean>;
  /** Progress text for the user. */
  report?(message: string): void;
  /** Steps for the log (no secrets): where a sign-in that seems stuck got to. */
  trace?(message: string): void;
  /**
   * Makes the callback reachable from the user's browser and returns the URL it is reachable at
   * (`vscode.env.asExternalUri` in a remote window: SSH, containers). The sign-in goes on only when that is the
   * registered Redirect URL itself.
   */
  exposeCallback?(redirectUri: string): PromiseLike<string>;
  /** Port to listen on (tests: 0 for any free port). */
  port?: number;
  timeoutMs?: number;
}

export interface SignInResult {
  /** The granted scopes. */
  scopes: string[];
  /** Set when the server refused the new token: the sign-in is kept, but sessions will fail until this is fixed. */
  warning?: string | undefined;
}

/** Thrown when the user cancelled (the progress notification's Cancel, or Deny in the browser). */
export class SignInCancelledError extends Error {
  constructor(message = 'Sign-in cancelled.') {
    super(message);
    this.name = 'SignInCancelledError';
  }
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="font-family: system-ui, sans-serif; margin: 3rem"><h1>${title}</h1><p>${text}</p></body></html>`;

/** Starts listening on 127.0.0.1 and ::1 (when there is IPv6), as `localhost` may resolve to either. */
async function listen(
  port: number,
  handler: http.RequestListener,
): Promise<{ port: number; close(): void }> {
  const servers: http.Server[] = [];
  const start = (host: string, p: number) =>
    new Promise<http.Server>((resolve, reject) => {
      const s = http.createServer(handler);
      s.once('error', reject);
      s.listen(p, host, () => {
        s.off('error', reject);
        resolve(s);
      });
    });
  const busy = (p: number) =>
    new OAuthError(
      `Port ${p} is in use by another program, so the sign-in cannot receive the browser's answer. ` +
        'Close the other program (or another sign-in) and try again.',
    );
  let first: http.Server;
  try {
    first = await start('127.0.0.1', port);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') throw busy(port);
    throw err;
  }
  servers.push(first);
  const actual = (first.address() as { port: number }).port;
  try {
    servers.push(await start('::1', actual));
  } catch (err) {
    // Only a missing IPv6 loopback is fine (browsers fall back to 127.0.0.1). Another program on [::1] would get
    // the browser's answer, code and all.
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      first.close();
      throw busy(actual);
    }
  }
  return {
    port: actual,
    close: () => {
      for (const s of servers) {
        s.close();
        s.closeAllConnections();
      }
    },
  };
}

/** The code from the browser's callback; rejects on `error`, cancellation or timeout. */
function awaitCallback(
  state: string,
  port: number,
  timeoutMs: number,
  cancel: AbortSignal,
  /** `active`: false once the sign-in settled (cancelled, timed out, answered). */
  onListening: (redirectUri: string, active: () => boolean) => Promise<void>,
): Promise<{ code: string; redirectUri: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    /** Closes the listener; set once it listens. */
    let close: (() => void) | undefined;
    const finish = (err: Error | undefined, value?: { code: string; redirectUri: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cancel.removeEventListener('abort', onAbort);
      // Let the browser receive the page before the sockets close.
      setTimeout(() => {
        close?.();
      }, 100);
      if (err) reject(err);
      else if (value) resolve(value);
    };
    const onAbort = () => {
      finish(new SignInCancelledError());
    };
    const timer = setTimeout(() => {
      finish(
        new OAuthError(
          `No answer from the browser within ${Math.round(timeoutMs / 60_000)} minutes. If the sign-in page ` +
            `showed an error about the redirect URL, register ${redirectUriFor(port || SIGN_IN_PORT)} in your app.`,
        ),
      );
    }, timeoutMs);
    if (cancel.aborted) {
      onAbort();
      return;
    }
    cancel.addEventListener('abort', onAbort);
    let redirectUri = '';
    listen(port, (req, res) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const page = (status: number, title: string, text: string) =>
        res
          .writeHead(status, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          })
          .end(PAGE(title, text));
      // Another tab or a stale page: not this sign-in.
      if (url.searchParams.get('state') !== state) {
        page(
          400,
          'Unknown sign-in',
          'This page belongs to another or an older sign-in. Return to VS Code.',
        );
        return;
      }
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      if (error) {
        page(200, 'Sign-in not completed', 'You can close this tab and return to VS Code.');
        finish(
          error === 'access_denied'
            ? new SignInCancelledError('The sign-in was declined in the browser.')
            : new OAuthError(`The sign-in page returned an error: ${error}.`),
        );
        return;
      }
      if (!code) {
        page(
          400,
          'Sign-in not completed',
          'The answer had no code. Return to VS Code and try again.',
        );
        finish(new OAuthError('The sign-in page returned no code.'));
        return;
      }
      page(200, 'Signed in', 'You can close this tab and return to VS Code.');
      finish(undefined, { code, redirectUri });
    }).then(
      async (l) => {
        close = () => {
          l.close();
        };
        redirectUri = redirectUriFor(l.port);
        if (settled) {
          l.close();
          return;
        }
        try {
          await onListening(redirectUri, () => !settled);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      },
      (err: unknown) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * Calls the server once with the token (`initialize`). Undefined when it answers 200; else what it said, for the user
 * (Slack's "App is not enabled for Slack MCP server access. Please enable it here: …").
 */
export async function checkServer(
  fetchFn: OAuthFetch,
  url: string,
  token: string,
): Promise<string | undefined> {
  let status: number;
  let text: string;
  try {
    [status, text] = await withDeadline(15_000, async (signal) => {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'sunbeam', version: '0' },
          },
        }),
        signal,
        redirect: 'error',
      });
      if (res.status === 200) await res.body?.cancel().catch(() => undefined);
      return [res.status, res.status === 200 ? '' : await readLimited(res, 4096)] as const;
    });
  } catch {
    return `Could not reach ${new URL(url).host} to check the sign-in.`;
  }
  if (status === 200) return undefined;
  let message: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } };
    if (typeof body.error?.message === 'string') message = body.error.message;
  } catch {
    // Not JSON.
  }
  return `${new URL(url).host} refused the new sign-in (HTTP ${status})${message ? `: ${message}` : '.'}`;
}

/**
 * Signs in to `server` in the browser and keeps the tokens. Throws `SignInCancelledError` when cancelled, else an
 * `OAuthError` saying what went wrong (nothing is kept then).
 */
export async function signIn(
  server: OAuthServerKey,
  deps: SignInDeps,
  cancel: AbortSignal,
): Promise<SignInResult> {
  deps.report?.('Finding the sign-in page…');
  const info = await discover(server.url, deps.fetchFn);
  deps.trace?.(`authorization server ${info.issuer}; waiting for the browser's answer`);
  if (cancel.aborted) throw new SignInCancelledError();
  const { verifier, challenge } = pkcePair();
  const state = newState();
  const { code, redirectUri } = await awaitCallback(
    state,
    deps.port ?? SIGN_IN_PORT,
    deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
    cancel,
    async (redirect, active) => {
      if (deps.exposeCallback) {
        // A remote window listens on the remote machine: the browser reaches it only through a forwarded port, and
        // only the registered Redirect URL (this exact port) is accepted by the authorization server.
        const reachable = new URL(await deps.exposeCallback(redirect));
        // Cancelled or timed out while forwarding: the listener is gone, so no browser page.
        if (!active()) return;
        const expected = new URL(redirect);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(reachable.hostname);
        if (
          !local ||
          reachable.protocol !== 'http:' ||
          reachable.port !== expected.port ||
          reachable.pathname !== expected.pathname ||
          reachable.search
        )
          throw new OAuthError(
            `This window runs on a remote machine, and VS Code could only make the sign-in reachable at ` +
              `${reachable.origin}, not at ${expected.origin} as registered in your app. Free port ` +
              `${expected.port} on this computer and try again, or sign in from a local window.`,
          );
      }
      const url = authorizeUrl(info, {
        clientId: server.clientId,
        scopes: server.scopes,
        redirectUri: redirect,
        challenge,
        state,
      });
      deps.trace?.(`listening on ${redirect}`);
      deps.report?.('Waiting for the sign-in in your browser…');
      if (!(await deps.openBrowser(url))) throw new OAuthError('Could not open the browser.');
    },
  );
  deps.report?.('Completing the sign-in…');
  const tokens = await exchangeCode(deps.fetchFn, info, {
    clientId: server.clientId,
    code,
    verifier,
    redirectUri,
    scopes: server.scopes,
  });
  await deps.tokens.save(server, info, tokens);
  const warning = await checkServer(deps.fetchFn, server.url, tokens.accessToken);
  return { scopes: tokens.scopes, ...(warning ? { warning } : {}) };
}
