/**
 * Temporary developer commands (phase 1 only, shown when the `soliscodeAiCoder.dev` context key is set).
 * To be removed or hidden in phase 3 when the Sessions Panel lands.
 */
import * as vscode from 'vscode';
import { type AcpConnection } from './acp/AcpConnection';
import { type ConnectionManager } from './acp/ConnectionManager';
import { type HarnessRegistry, showLaunchError } from './harness/HarnessRegistry';
import { errorMessage } from './util/logger';

interface DevSession {
  connection: AcpConnection;
  sessionId: string;
  cwd: string;
}

export function registerDevCommands(
  context: vscode.ExtensionContext,
  registry: HarnessRegistry,
  manager: ConnectionManager,
  log: vscode.LogOutputChannel,
): void {
  const sessions = new Map<string, DevSession>();

  const pickSession = async (): Promise<DevSession | undefined> => {
    const live = [...sessions.values()].filter((s) => s.connection.isConnected);
    if (!live.length) {
      void vscode.window.showInformationMessage('No dev sessions. Run "Dev: Start Session" first.');
      return undefined;
    }
    if (live.length === 1) return live[0];
    const picked = await vscode.window.showQuickPick(
      live.map((s) => ({ label: s.connection.displayName, description: s.sessionId, detail: s.cwd, s })),
      { title: 'Pick a session' },
    );
    return picked?.s;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('soliscodeAiCoder.dev.startSession', async () => {
      const harness = await vscode.window.showQuickPick(
        registry
          .getAll()
          .map((h) => ({ label: h.displayName, description: h.id, detail: registry.describe(h), h })),
        { title: 'Start session — pick a harness' },
      );
      if (!harness) return;
      const folders = vscode.workspace.workspaceFolders ?? [];
      let cwd: string | undefined;
      if (folders.length === 1) cwd = folders[0]!.uri.fsPath;
      else if (folders.length > 1) {
        cwd = (await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Working directory' }))?.uri.fsPath;
      } else {
        cwd = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false }))?.[0]
          ?.fsPath;
      }
      if (!cwd) return;
      try {
        const connection = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Starting ${harness.h.displayName}…` },
          () => manager.connect(harness.h.id, cwd),
        );
        const { sessionId } = await connection.newSession({ cwd });
        sessions.set(sessionId, { connection, sessionId, cwd });
        connection.onDisconnected(() => sessions.delete(sessionId));
        log.info(
          `[dev] ${connection.displayName} session ${sessionId} started in ${cwd} (ACP v${connection.protocolVersion})`,
        );
        void vscode.window.showInformationMessage(`${connection.displayName} session started.`);
      } catch (err) {
        log.error(`[dev] start session failed: ${errorMessage(err)}`);
        await showLaunchError(err);
      }
    }),

    vscode.commands.registerCommand('soliscodeAiCoder.dev.prompt', async () => {
      const s = await pickSession();
      if (!s) return;
      const text = await vscode.window.showInputBox({
        title: `Prompt ${s.connection.displayName}`,
        ignoreFocusOut: true,
      });
      if (!text) return;
      let line = '';
      const flush = () => {
        if (line) log.info(`[agent] ${line}`);
        line = '';
      };
      const sub = s.connection.onSessionUpdate((e) => {
        if (e.sessionId !== s.sessionId) return;
        if (e.update.sessionUpdate === 'agent_message_chunk') {
          const content = e.update.content as { type?: string; text?: string } | undefined;
          if (content?.type !== 'text' || !content.text) return;
          const parts = (line + content.text).split('\n');
          line = parts.pop() ?? '';
          for (const p of parts) log.info(`[agent] ${p}`);
        } else {
          flush();
          log.info(`[update] ${e.update.sessionUpdate}${e.known ? '' : ' (unknown variant)'}`);
        }
      });
      log.info(`[you] ${text}`);
      try {
        const result = await s.connection.prompt(s.sessionId, text);
        flush();
        log.info(`[dev] turn ended: ${result.stopReason ?? 'unknown stop reason'}`);
      } catch (err) {
        flush();
        log.error(`[dev] prompt failed: ${errorMessage(err)}`);
      } finally {
        sub.dispose();
      }
      log.show(true);
    }),

    vscode.commands.registerCommand('soliscodeAiCoder.dev.stopSession', async () => {
      const s = await pickSession();
      if (!s) return;
      await s.connection.shutdown();
      sessions.delete(s.sessionId);
      log.info(`[dev] session ${s.sessionId} stopped`);
    }),
  );
}
