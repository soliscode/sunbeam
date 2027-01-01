/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #388: the relay between an agent and an MCP server that signs in with OAuth. It serves one loopback route
 * (`LoopbackMcpServer.registerHandler`; the route's own bearer token is checked there) and forwards each request to
 * the real server with `Authorization: Bearer <access token>` instead, so the token never reaches the agent process.
 * Responses (JSON or SSE streams) and the `Mcp-Session-Id` header pass through unchanged.
 *
 * Before the token expires it is refreshed (`McpOAuthTokens`). When the server still answers 401, the token is
 * refreshed once more and the request retried. When only a new sign-in helps, the agent gets a 401 with a JSON-RPC
 * error saying so (without a `WWW-Authenticate` challenge, so the agent does not try a sign-in of its own) and
 * `onNeedsSignIn` is called, once until the next sign-in. Because the relay adds the token, a running session works
 * again right after the user signs in. No VS Code API.
 */
import type { LoopbackHandler } from '../LoopbackMcpServer';
import { type McpOAuthTokens, NeedsSignInError, type OAuthServerKey } from './McpOAuthTokens';
import { OAuthError, secureUrl } from './oauthClient';

/** The `fetch` used upstream (global `fetch`; fakes in tests). */
export type RelayFetch = (request: Request) => Promise<Response>;

export interface OAuthRelayOptions {
  /** The server's name, for messages. */
  name: string;
  server: OAuthServerKey;
  tokens: McpOAuthTokens;
  fetchFn?: RelayFetch | undefined;
  /** Called when the server needs a new sign-in (with the reason), once until a request succeeds again. */
  onNeedsSignIn(reason: string): void;
  warn(message: string): void;
}

/** Request headers not forwarded: hop-by-hop, the loopback route's own token, and browser-ish context. */
const DROP_REQUEST = new Set([
  'host',
  'authorization',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'upgrade',
  'cookie',
  'origin',
  'referer',
  'proxy-authorization',
  'te',
  'trailer',
  'accept-encoding',
]);
/** Response headers not passed back: `fetch` already decoded the body; the length and framing are Node's. */
const DROP_RESPONSE = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'www-authenticate',
  'set-cookie',
]);

/** A JSON-RPC error answer for the agent (id `null`: the relay does not parse the request). */
function rpcError(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message } }),
    { status, headers: { 'content-type': 'application/json' } },
  );
}

export function createOAuthRelay(o: OAuthRelayOptions): LoopbackHandler {
  const fetchFn: RelayFetch = o.fetchFn ?? ((r) => fetch(r));
  // The token goes only over https (or to a loopback test server): over http anyone on the way could read it.
  const upstream = secureUrl(o.server.url);
  if (!upstream) {
    const refusal = `The MCP server "${o.name}" signs in, so its URL must be an https URL; Sunbeam does not send it a token.`;
    o.warn(refusal);
    return { fetch: () => Promise.resolve(rpcError(502, refusal)), close: () => Promise.resolve() };
  }
  let reported = false;

  const needsSignIn = (reason: string): Response => {
    if (!reported) {
      reported = true;
      o.onNeedsSignIn(reason);
    }
    return rpcError(
      401,
      `The MCP server "${o.name}" needs a sign-in (${reason}). Sign in from Manage MCP Servers in Sunbeam; this ` +
        'session can use the server again right after.',
    );
  };

  const forward = async (request: Request, body: ArrayBuffer | undefined, token: string) => {
    const headers = new Headers();
    request.headers.forEach((value, key) => {
      if (!DROP_REQUEST.has(key.toLowerCase())) headers.set(key, value);
    });
    headers.set('authorization', `Bearer ${token}`);
    const target = new URL(upstream);
    // The route path is the relay's own; a query string the client added joins the server URL's own.
    new URL(request.url).searchParams.forEach((value, name) => {
      target.searchParams.append(name, value);
    });
    return fetchFn(
      new Request(target, {
        method: request.method,
        headers,
        ...(body ? { body } : {}),
        signal: request.signal,
        redirect: 'manual',
      }),
    );
  };

  return {
    async fetch(request: Request): Promise<Response> {
      const body =
        request.method === 'GET' || request.method === 'HEAD'
          ? undefined
          : await request.arrayBuffer();
      let response: Response;
      let refused = false;
      try {
        let token = await o.tokens.accessToken(o.server);
        response = await forward(request, body, token);
        if (response.status === 401) {
          // Refused though valid by its expiry: revoked, or rotated elsewhere. Refresh once (unless another request
          // did already) and retry.
          await response.body?.cancel();
          token = await o.tokens.accessToken(o.server, token);
          response = await forward(request, body, token);
        }
        if (response.status === 401) {
          await response.body?.cancel();
          // Not marked: a newer token (a new sign-in, another refresh) replaced the refused one; it gets one try.
          if (await o.tokens.expire(o.server, token)) refused = true;
          else {
            token = await o.tokens.accessToken(o.server, token);
            response = await forward(request, body, token);
            if (response.status === 401) {
              await response.body?.cancel();
              await o.tokens.expire(o.server, token);
              refused = true;
            }
          }
        }
      } catch (err) {
        if (err instanceof NeedsSignInError) return needsSignIn(err.reason);
        if (request.signal.aborted) return new Response(null, { status: 499 });
        const message =
          err instanceof OAuthError
            ? err.message
            : `could not reach ${upstream.host} (${err instanceof Error ? err.message : String(err)})`;
        o.warn(`MCP server "${o.name}": ${message}`);
        return rpcError(
          502,
          `The MCP server "${o.name}" could not be reached through Sunbeam: ${message}`,
        );
      }
      if (refused) return needsSignIn('the server refused the sign-in');
      reported = false;
      const headers = new Headers();
      response.headers.forEach((value, key) => {
        if (!DROP_RESPONSE.has(key.toLowerCase())) headers.set(key, value);
      });
      return new Response(response.body, { status: response.status, headers });
    },
    close: () => Promise.resolve(),
  };
}
