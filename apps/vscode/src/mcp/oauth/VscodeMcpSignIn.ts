/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #388: the VS Code side of MCP sign-ins. Tokens live in `SecretStorage` (shared by every window: another window's
 * sign-in reaches this one's listeners). A sign-in runs in a cancellable progress notification. A server that needs a
 * sign-in is announced once with a **Sign In** button (user decision: a notification at session start, and when a
 * running session's sign-in expires), again only after the user signed in or out of it.
 */
import * as vscode from 'vscode';
import { errorMessage, type Logger } from '@soliscode/sunbeam-core/util/logger';
import { type SecretStore } from '@soliscode/sunbeam-core/util/secretStore';
import { McpOAuthTokens, type OAuthServerKey } from './McpOAuthTokens';
import { type OAuthFetch } from './oauthClient';
import { signIn, SignInCancelledError } from './signIn';

/** A server as the user knows it: its name and what identifies its sign-in. */
export type NamedSignInServer = OAuthServerKey & { name: string };

const SIGN_IN = 'Sign In';
const OPEN_LINK = 'Open Link';

const fetchFn: OAuthFetch = (url, init) => fetch(url, init);

export class VscodeMcpSignIn implements vscode.Disposable {
  readonly tokens: McpOAuthTokens;
  private readonly running = new Map<string, Promise<boolean>>();
  /** Servers already announced as needing a sign-in (by token key). */
  private readonly announced = new Set<string>();
  private readonly subscriptions: { dispose(): void }[] = [];
  /** Tests: a browser stand-in and a free port instead of `openExternal` and 29170. */
  testHooks: { openBrowser?: (url: string) => Promise<boolean>; port?: number } = {};

  constructor(
    secrets: SecretStore,
    private readonly logger: Logger,
  ) {
    this.tokens = new McpOAuthTokens(secrets, fetchFn);
    this.subscriptions.push(
      secrets.onDidChange((key) => {
        if (McpOAuthTokens.owns(key))
          this.tokens.changedElsewhere(key).catch((err: unknown) => {
            this.logger.warn(`MCP sign-in: could not read a changed sign-in: ${errorMessage(err)}`);
          });
      }),
    );
    const sub = this.tokens.onDidChange((key) => {
      if (key) this.announced.delete(McpOAuthTokens.keyOf(key));
      else this.announced.clear();
    });
    this.subscriptions.push(
      new vscode.Disposable(() => {
        sub.dispose();
      }),
    );
  }

  /** Signs in to `server` (one sign-in per server at a time). Resolves true when signed in. */
  signIn(server: NamedSignInServer): Promise<boolean> {
    const key = McpOAuthTokens.keyOf(server);
    const running = this.running.get(key);
    if (running) return running;
    const p = this.run(server).finally(() => this.running.delete(key));
    this.running.set(key, p);
    return p;
  }

  private async run(server: NamedSignInServer): Promise<boolean> {
    try {
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Signing in to the MCP server "${server.name}"`,
          cancellable: true,
        },
        (progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => {
            abort.abort();
          });
          const trace = (message: string) => {
            this.logger.info(`MCP server "${server.name}": sign-in: ${message}`);
          };
          // Each request of the sign-in in the log (method, URL without query, status, time; never bodies).
          const traced: OAuthFetch = async (url, init) => {
            const u = new URL(url);
            const what = `${init.method} ${u.origin}${u.pathname}`;
            const started = Date.now();
            trace(`${what} …`);
            try {
              const res = await fetchFn(url, init);
              trace(`${what} → HTTP ${res.status} (${Date.now() - started} ms)`);
              return res;
            } catch (err) {
              trace(`${what} → failed after ${Date.now() - started} ms: ${errorMessage(err)}`);
              throw err;
            }
          };
          return signIn(
            server,
            {
              tokens: this.tokens,
              fetchFn: traced,
              trace,
              openBrowser: (url) =>
                this.testHooks.openBrowser?.(url) ??
                vscode.env.openExternal(vscode.Uri.parse(url, true)),
              ...(this.testHooks.port !== undefined ? { port: this.testHooks.port } : {}),
              // A remote window (SSH, containers) listens on the remote machine: forward the callback port.
              ...(vscode.env.remoteName
                ? {
                    exposeCallback: async (uri: string) =>
                      (await vscode.env.asExternalUri(vscode.Uri.parse(uri, true))).toString(),
                  }
                : {}),
              report: (message) => {
                progress.report({ message });
                trace(message);
              },
            },
            abort.signal,
          );
        },
      );
      this.logger.info(
        `MCP server "${server.name}": signed in (scopes: ${result.scopes.join(' ') || 'none'}).`,
      );
      if (result.warning) {
        this.logger.warn(`MCP server "${server.name}": ${result.warning}`);
        const link = /https:\/\/\S+[^\s.,;)]/.exec(result.warning)?.[0];
        // Not awaited: the sign-in is done, and a new one must not wait for this notification to close.
        void vscode.window
          .showWarningMessage(
            `Signed in to "${server.name}", but the server refused the sign-in: ${result.warning}`,
            ...(link ? [OPEN_LINK] : []),
          )
          .then(async (choice) => {
            if (choice === OPEN_LINK && link)
              await vscode.env.openExternal(vscode.Uri.parse(link, true));
          })
          .then(undefined, (err: unknown) => {
            this.logger.warn(
              `MCP server "${server.name}": could not open the link: ${errorMessage(err)}`,
            );
          });
      } else
        void vscode.window.showInformationMessage(`Signed in to the MCP server "${server.name}".`);
      return true;
    } catch (err) {
      if (err instanceof SignInCancelledError) {
        this.logger.info(`MCP server "${server.name}": ${err.message}`);
        return false;
      }
      this.logger.warn(`MCP server "${server.name}": sign-in failed: ${errorMessage(err)}`);
      void vscode.window.showErrorMessage(
        `Sign-in to the MCP server "${server.name}" failed: ${errorMessage(err)}`,
      );
      return false;
    }
  }

  /** Forgets the server's tokens (revoking them where the server can). */
  async signOut(server: NamedSignInServer): Promise<void> {
    const revoked = await this.tokens.signOut(server);
    this.logger.info(
      `MCP server "${server.name}": signed out${revoked ? ' (tokens revoked)' : ''}.`,
    );
  }

  /**
   * Announces once that `server` needs a sign-in; Sign In starts it. `start`: a session started without it;
   * `session`: a running session's sign-in expired (the relay resumes after the sign-in).
   */
  notifyNeedsSignIn(server: NamedSignInServer, reason: string, when: 'start' | 'session'): void {
    const key = McpOAuthTokens.keyOf(server);
    if (this.announced.has(key) || this.running.has(key)) return;
    this.announced.add(key);
    this.logger.info(`MCP server "${server.name}": ${reason}.`);
    void vscode.window
      .showWarningMessage(
        `The MCP server "${server.name}" ${reason === 'needs sign-in' ? 'needs a sign-in' : `needs a new sign-in (${reason})`}. ` +
          (when === 'start'
            ? 'Sessions start without it until you sign in; a running session gets it when it reconnects.'
            : 'Sessions using it work again right after you sign in.'),
        SIGN_IN,
      )
      .then((choice) => (choice === SIGN_IN ? this.signIn(server) : undefined));
  }

  dispose(): void {
    for (const s of this.subscriptions) s.dispose();
  }
}
