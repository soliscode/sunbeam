/**
 * Temporary developer commands (shown when the `soliscodeAiCoder.dev` context key is set). Start/prompt/stop
 * are to be removed or hidden in phase 3 when the Sessions Panel lands; `dumpStore` stays as a debug aid.
 */
import * as vscode from 'vscode';
import { type HarnessRegistry, showLaunchError } from './harness/HarnessRegistry';
import { dumpStore } from './model/serialize';
import { type SessionService } from './model/SessionService';
import { type SessionLive } from './model/types';
import { errorMessage } from './util/logger';

export function registerDevCommands(
  context: vscode.ExtensionContext,
  registry: HarnessRegistry,
  sessions: SessionService,
  log: vscode.LogOutputChannel,
): void {
  const store = sessions.store;

  const pickSession = async (): Promise<SessionLive | undefined> => {
    const live = store.topLevel().filter((s) => s.connected);
    if (!live.length) {
      void vscode.window.showInformationMessage(
        'No connected sessions. Run "Dev: Start Session" first.',
      );
      return undefined;
    }
    if (live.length === 1) return live[0];
    const picked = await vscode.window.showQuickPick(
      live.map((s) => ({
        label: s.record.titleOverride ?? s.title ?? s.record.cwd,
        description: s.id,
        detail: `${s.agentInfo?.title ?? s.record.harnessId} · ${s.state ?? '—'}`,
        s,
      })),
      { title: 'Pick a session' },
    );
    return picked?.s;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('soliscodeAiCoder.dev.startSession', async () => {
      const harness = await vscode.window.showQuickPick(
        registry.getAll().map((h) => ({
          label: h.displayName,
          description: h.id,
          detail: registry.describe(h),
          h,
        })),
        { title: 'Start session — pick a harness' },
      );
      if (!harness) return;
      const folders = vscode.workspace.workspaceFolders ?? [];
      let cwd: string | undefined;
      if (folders.length === 1) cwd = folders[0]?.uri.fsPath;
      else if (folders.length > 1) {
        cwd = (await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Working directory' }))
          ?.uri.fsPath;
      } else {
        cwd = (
          await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false })
        )?.[0]?.fsPath;
      }
      if (!cwd) return;
      try {
        const session = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Starting ${harness.h.displayName}…`,
          },
          () => sessions.startSession(harness.h.id, cwd),
        );
        log.info(
          `[dev] ${harness.h.displayName} session ${session.id} started in ${cwd} (ACP v${String(session.protocolVersion)})`,
        );
        void vscode.window.showInformationMessage(`${harness.h.displayName} session started.`);
      } catch (err) {
        log.error(`[dev] start session failed: ${errorMessage(err)}`);
        await showLaunchError(err);
      }
    }),

    vscode.commands.registerCommand('soliscodeAiCoder.dev.prompt', async () => {
      const s = await pickSession();
      if (!s) return;
      const text = await vscode.window.showInputBox({
        title: `Prompt ${s.agentInfo?.title ?? s.record.harnessId}`,
        ignoreFocusOut: true,
      });
      if (!text) return;
      log.info(`[you] ${text}`);
      try {
        const result = await sessions.prompt(s.id, text);
        const reply = [...s.transcript]
          .reverse()
          .find((t) => t.kind === 'message' && t.role === 'agent');
        if (reply?.kind === 'message')
          for (const line of reply.text.split('\n')) log.info(`[agent] ${line}`);
        log.info(`[dev] turn ended: ${result.stopReason ?? 'unknown stop reason'}`);
      } catch (err) {
        log.error(`[dev] prompt failed: ${errorMessage(err)}`);
      }
      log.show(true);
    }),

    vscode.commands.registerCommand('soliscodeAiCoder.dev.stopSession', async () => {
      const s = await pickSession();
      if (!s) return;
      await sessions.close(s.id);
      log.info(`[dev] session ${s.id} stopped`);
    }),

    vscode.commands.registerCommand('soliscodeAiCoder.dev.dumpStore', async () => {
      store.flush();
      await store.settled();
      const doc = await vscode.workspace.openTextDocument({
        language: 'json',
        content: JSON.stringify(dumpStore(store), null, 2),
      });
      await vscode.window.showTextDocument(doc, { preview: false });
    }),
  );
}
