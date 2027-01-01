/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #388: the MCP servers that sign in with OAuth, for one session setup. A signed-in server gets a relay route on the
 * loopback listener for this session and is sent as an http server (the route's own bearer token in the header), or
 * through the stdio bridge to an agent that takes only stdio. A server that is not signed in (or whose sign-in
 * expired, or whose scopes changed) is left out with the reason, and `onNeedsSignIn` is called so the user can sign
 * in (user decision: sessions start without it). The routes end with the agent's connection. No VS Code API.
 */
import type { McpServerSpec, McpSupport } from '@soliscode/sunbeam-core/acp/types';
import { errorMessage, type Logger } from '@soliscode/sunbeam-core/util/logger';
import type { LoopbackMcpServer } from '../LoopbackMcpServer';
import type { SkippedMcpServer } from '@soliscode/sunbeam-core/mcp/mcpServers';
import type { SignInMcpServer } from '@soliscode/sunbeam-core/mcp/resolveMcpServers';
import type { McpOAuthTokens } from './McpOAuthTokens';
import { createOAuthRelay, type RelayFetch } from './oauthRelay';

/** The part of the agent's connection the host needs (`AcpConnection`; fakes in tests). */
interface HostConnection {
  capabilities: { mcp: McpSupport };
  isConnected: boolean;
  onDisconnected(listener: () => void): { dispose(): unknown };
}

export interface OAuthMcpHostOptions {
  tokens: McpOAuthTokens;
  loopback: Pick<LoopbackMcpServer, 'registerHandler'>;
  /** How the stdio bridge is launched (`dist/mcpBridge.js`), as for the built-in server. */
  bridge: { command: string; args: string[]; env: Record<string, string> };
  /** A server needs a sign-in: at session start (`start`: left out) or while a session uses it (`session`). */
  onNeedsSignIn(server: SignInMcpServer, reason: string, when: 'start' | 'session'): void;
  logger: Logger;
  fetchFn?: RelayFetch | undefined;
}

export class OAuthMcpHost {
  constructor(private readonly o: OAuthMcpHostOptions) {}

  /** The specs to send and the servers left out. Never throws. */
  async attach(
    connection: HostConnection,
    servers: readonly SignInMcpServer[],
  ): Promise<{ sent: McpServerSpec[]; skipped: SkippedMcpServer[] }> {
    const sent: McpServerSpec[] = [];
    const skipped: SkippedMcpServer[] = [];
    const disposers: (() => Promise<void>)[] = [];
    const support = connection.capabilities.mcp;
    for (const server of servers) {
      if (!support.http && !support.stdio) {
        skipped.push({
          name: server.name,
          reason: 'the agent supports neither HTTP nor stdio MCP servers',
        });
        continue;
      }
      try {
        const reason = await this.o.tokens.needsSignInReason(server);
        if (reason) {
          skipped.push({ name: server.name, reason });
          this.o.onNeedsSignIn(server, reason, 'start');
          continue;
        }
        const reg = await this.o.loopback.registerHandler(
          createOAuthRelay({
            name: server.name,
            server,
            tokens: this.o.tokens,
            fetchFn: this.o.fetchFn,
            onNeedsSignIn: (r) => {
              this.o.onNeedsSignIn(server, r, 'session');
            },
            warn: (m) => {
              this.o.logger.warn(m);
            },
          }),
        );
        disposers.push(() => reg.dispose());
        sent.push(
          support.http
            ? {
                transport: 'http',
                name: server.name,
                url: reg.url,
                headers: { Authorization: `Bearer ${reg.token}` },
              }
            : {
                transport: 'stdio',
                name: server.name,
                command: this.o.bridge.command,
                args: this.o.bridge.args,
                env: {
                  ...this.o.bridge.env,
                  SUNBEAM_MCP_URL: reg.url,
                  SUNBEAM_MCP_TOKEN: reg.token,
                },
              },
        );
      } catch (err) {
        skipped.push({
          name: server.name,
          reason: `the sign-in relay failed (${errorMessage(err)})`,
        });
      }
    }
    if (!disposers.length) return { sent, skipped };
    const end = () => {
      for (const d of disposers) void d();
    };
    const sub = connection.onDisconnected(() => {
      sub.dispose();
      end();
    });
    // The agent may have exited while the routes were registered (as for the built-in server, #163).
    if (!connection.isConnected) {
      sub.dispose();
      end();
      return { sent: [], skipped };
    }
    return { sent, skipped };
  }
}
