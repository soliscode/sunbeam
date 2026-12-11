/**
 * Attaches the built-in Sunbeam MCP server to a session (#66). Transport by what the agent advertises: MCP over
 * ACP (no extra process or port), else loopback HTTP with a per-session bearer token, else a stdio bridge to that
 * endpoint. The server's tools are bound to the session's roots; the registration ends with the connection.
 * No VS Code API: trust and settings come in through `groups`, read at every setup and every MCP request, so
 * turning a group off takes effect at the agent's next call.
 */
import { type AcpConnection } from '../acp/AcpConnection';
import { type McpServerHandle, type McpServerSpec, type SessionRoots } from '../acp/types';
import { errorMessage, type Logger } from '../util/logger';
import { type IdeContextSource } from './ide/ideContext';
import { createSunbeamMcpServer, SUNBEAM_MCP_NAME } from './ide/ideServer';
import { type LoopbackMcpServer } from './LoopbackMcpServer';
import { ProposalTracker } from './ui/proposals';
import { type UiControlPort } from './ui/uiControl';
import { type ConfigControlPort } from './config/configControl';

/** How the stdio bridge is launched: VS Code's own runtime running `dist/mcpBridge.js`. */
interface BridgeLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The tool groups that are on (all off in an untrusted workspace). */
interface SunbeamMcpGroups {
  /** `sunbeam.mcp.ideContext` (#66). */
  ideContext: boolean;
  /** `sunbeam.mcp.uiControl` (#158). */
  uiControl: boolean;
  /** `sunbeam.mcp.configuration` (#158). */
  configuration: boolean;
}

export interface BuiltinMcpHostOptions {
  groups: () => SunbeamMcpGroups;
  source: IdeContextSource;
  /** The UI control group's access to Sunbeam (#158; bound once the views exist); the group is off without it. */
  ui?: (() => UiControlPort | undefined) | undefined;
  /** The configuration group's access to settings (#158); the group is off without it. */
  config?: ConfigControlPort | undefined;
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

  /**
   * The `mcpServers` entry for a setup request, or undefined when every group is off or no transport fits.
   * `caller` names the session once known (a new session's id comes with the `session/new` answer). Never throws.
   */
  async attach(
    connection: McpConnection,
    roots: SessionRoots,
    caller: () => string | undefined = () => undefined,
  ): Promise<McpServerSpec | undefined> {
    if (!this.anyGroup()) return undefined;
    const allRoots = [roots.cwd, ...roots.additionalDirectories];
    // Proposals outlive the per-request server: one tracker for the session's registration.
    const proposals = new ProposalTracker();
    const factory = () => {
      const groups = this.o.groups();
      const ui = this.o.ui?.();
      return createSunbeamMcpServer({
        roots: allRoots,
        source: groups.ideContext ? this.o.source : undefined,
        ui: groups.uiControl && ui ? { port: ui, caller, roots: allRoots, proposals } : undefined,
        config: groups.configuration ? this.o.config : undefined,
        version: this.o.version,
      });
    };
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

  private anyGroup(): boolean {
    const groups = this.o.groups();
    return (
      groups.ideContext ||
      (groups.uiControl && this.o.ui?.() !== undefined) ||
      (groups.configuration && this.o.config !== undefined)
    );
  }
}
