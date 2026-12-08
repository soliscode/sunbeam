import path from 'node:path';
import * as vscode from 'vscode';
import { type SessionStore } from '../model/SessionStore';
import { type TrackingBroker } from '../model/TrackingBroker';
import { type ChatPanels } from './ChatPanels';
import { nodeTitle } from './chatPresentation';

/**
 * "Respond to Pending Request…" (keyboard fallback for permission / elicitation cards) and "Add Selection
 * to Chat" (editor context menu).
 */
export function registerChatCommands(deps: {
  store: SessionStore;
  broker: TrackingBroker;
  chat: ChatPanels;
  selectedSession(): string | undefined;
}): vscode.Disposable {
  const { store, broker, chat } = deps;
  return vscode.Disposable.from(
    vscode.commands.registerCommand('soliscodeAiCoder.respondToPendingRequest', async () => {
      const items = broker.pendingKeys.flatMap((key) => {
        const interaction = store.interaction(key);
        const sessionId = broker.sessionOf(key);
        if (!interaction || !sessionId) return [];
        const d = interaction.detail;
        return [
          {
            label: `$(${d.kind === 'permission' ? 'shield' : 'question'}) ${d.kind === 'permission' ? d.title : d.message}`,
            description: nodeTitle(store, sessionId),
            key,
            sessionId,
          },
        ];
      });
      if (items.length === 0) {
        void vscode.window.showInformationMessage('No requests are waiting for an answer.');
        return;
      }
      const picked =
        items.length === 1
          ? items[0]
          : await vscode.window.showQuickPick(items, {
              title: 'Respond to Pending Request',
              matchOnDescription: true,
            });
      if (!picked) return;
      await broker.answerWithFallback(picked.key);
    }),
    vscode.commands.registerCommand('soliscodeAiCoder.addSelectionToChat', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        void vscode.window.showInformationMessage('Select some text first.');
        return;
      }
      const sessions = store.topLevel().filter((s) => s.connected);
      if (sessions.length === 0) {
        void vscode.window.showInformationMessage('No connected session to send the selection to.');
        return;
      }
      const selected = deps.selectedSession();
      const items = sessions
        .map((s) => ({ label: nodeTitle(store, s.id), description: s.record.cwd, id: s.id }))
        .sort((a, b) => (a.id === selected ? -1 : b.id === selected ? 1 : 0));
      const target =
        items.length === 1
          ? items[0]
          : await vscode.window.showQuickPick(items, { title: 'Add Selection to Chat' });
      if (!target) return;
      const { selection, document } = editor;
      const name = `${path.basename(document.uri.fsPath)}:${selection.start.line + 1}-${selection.end.line + 1}`;
      chat.attach(target.id, {
        uri: document.uri.toString(),
        name,
        text: document.getText(selection),
      });
    }),
  );
}
