/**
 * Attaches the built-in Sunbeam MCP server to a session (#66). Transport by what the agent advertises: MCP over
 * ACP (no extra process or port), else loopback HTTP with a per-session bearer token, else a stdio bridge to that
 * endpoint. The server's tools are bound to the session's roots; the registration ends with the connection.
 * No VS Code API: trust and settings come in through `enabled`.
 */
import { type AcpConnection } from '../acp/AcpConnection';
import { type McpServerHandle, type McpServerSpec, type SessionRoots } from '../acp/types';
import { errorMessage, type Logger } from '../util/logger';
import { type IdeContextSource } from './ide/ideContext';
import { createSunbeamMcpServer, SUNBEAM_MCP_NAME } from './ide/ideServer';
import { type LoopbackMcpServer } from './LoopbackMcpServer';

/** How the stdio bridge is launched: VS Code's own runtime running `dist/mcpBridge.js`. */
interface BridgeLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface BuiltinMcpHostOptions {
  /** Trusted workspace and at least one tool group on (`sunbeam.mcp.ideContext`). Read at every setup. */
  enabled: () => boolean;
  source: IdeContextSource;
  loopback: LoopbackMcpServer;
  bridge: BridgeLaunch;
  version: string;
  logger: Logger;
}

/** The connection surface the host needs (`AcpConnection`; fakes in tests). */
export type McpConnection = Pick<
  AcpConnection,
  'capabilities' | 'registerMcpServer' | 'onDisconnected' | 'isConnected'
>;

export class BuiltinMcpHost {
  constructor(private readonly o: BuiltinMcpHostOptions) {}

  /** The `mcpServers` entry for a setup request, or undefined when off or no transport fits. Never throws. */
  async attach(connection: McpConnection, roots: SessionRoots): Promise<McpServerSpec | undefined> {
    if (!this.o.enabled()) return undefined;
    const allRoots = [roots.cwd, ...roots.additionalDirectories];
    const factory = () =>
      createSunbeamMcpServer({ roots: allRoots, source: this.o.source, version: this.o.version });
    const support = connection.capabilities.mcp;
    let handle: McpServerHandle | undefined;
    try {
      if (support.acp) handle = connection.registerMcpServer(SUNBEAM_MCP_NAME, factory);
      if (!handle && (support.http || support.stdio)) {
        const reg = await this.o.loopback.register(factory);
        const spec: McpServerSpec = support.http
          ? {
              transport: 'http',
              name: SUNBEAM_MCP_NAME,
              url: reg.url,
              headers: { Authorization: `Bearer ${reg.token}` },
            }
          : {
              transport: 'stdio',
              name: SUNBEAM_MCP_NAME,
              command: this.o.bridge.command,
              args: this.o.bridge.args,
              env: { ...this.o.bridge.env, SUNBEAM_MCP_URL: reg.url, SUNBEAM_MCP_TOKEN: reg.token },
            };
        handle = { spec, dispose: () => reg.dispose() };
      }
    } catch (err) {
      this.o.logger.warn(`Sunbeam MCP server not attached: ${errorMessage(err)}`);
      return undefined;
    }
    if (!handle) {
      this.o.logger.info(
        'Sunbeam MCP server not attached: the agent advertises no MCP transport Sunbeam can serve.',
      );
      return undefined;
    }
    const registration = handle;
    const sub = connection.onDisconnected(() => {
      sub.dispose();
      void registration.dispose();
    });
    // The loopback listener may still have been binding when the agent exited: that disconnect fired before the
    // subscription above, so check again and end the route now (review finding on #163).
    if (!connection.isConnected) {
      sub.dispose();
      void registration.dispose();
      return undefined;
    }
    return registration.spec;
  }
}
