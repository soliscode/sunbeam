/**
 * VS Code side of the MCP server configuration (#66): reads `sunbeam.mcpServers`, the harness entry and the
 * session's `.mcp.json`, and tells the user once per harness and server when one is not sent.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import * as vscode from 'vscode';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import { isExecutableFile } from '../harness/localCli';
import { type Logger } from '../util/logger';
import { type SkippedMcpServer } from './mcpServers';
import { resolveMcpServers, type ResolvedMcpServers } from './resolveMcpServers';

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export class McpServerSettings {
  /** Configuration warnings and skipped servers already shown (each once per window). */
  private readonly shown = new Set<string>();

  constructor(
    private readonly registry: HarnessRegistry,
    private readonly logger: Logger,
  ) {}

  resolve(harnessId: string, cwd: string): Promise<ResolvedMcpServers> {
    const def = this.registry.get(harnessId);
    return resolveMcpServers(
      {
        harnessId,
        harnessServers: def?.mcpServers,
        readMcpJson: def?.readMcpJson,
        globalServers: vscode.workspace.getConfiguration('sunbeam').get<unknown>('mcpServers'),
        cwd,
        vars: {
          userHome: os.homedir(),
          workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
          cwd,
          env: process.env,
        },
        platform: process.platform,
      },
      {
        readFile: readIfExists,
        isExecutable: isExecutableFile,
        warn: (message) => {
          if (this.once(`config:${message}`)) this.logger.warn(`Invalid MCP setting: ${message}`);
        },
      },
    );
  }

  /** One warning per harness and server per window; the log has every occurrence. */
  skipped(harnessId: string, skipped: readonly SkippedMcpServer[]): void {
    const fresh = skipped.filter((s) => this.once(`skip:${harnessId}:${s.name}:${s.reason}`));
    if (!fresh.length) return;
    const name = this.registry.get(harnessId)?.displayName ?? harnessId;
    const list = fresh.map((s) => `"${s.name}" (${s.reason})`).join('; ');
    void vscode.window
      .showWarningMessage(`${name}: MCP servers not passed to the agent: ${list}.`, 'Open Settings')
      .then((choice) => {
        if (choice)
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'sunbeam.mcpServers',
          );
      });
  }

  private once(key: string): boolean {
    if (this.shown.has(key)) return false;
    this.shown.add(key);
    return true;
  }
}
