import * as vscode from 'vscode';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';

/** Chat editor tabs, one per session (overview D6). Phase 6 replaces the placeholder implementation. */
export interface ChatPanels {
  isOpen(sessionId: string): boolean;
  /** Opens the session's chat tab, or reveals it if it is already open. */
  open(sessionId: string): void;
  /** Reveals an existing tab; never creates one. Returns false when the session has no tab. */
  reveal(sessionId: string, preserveFocus: boolean): boolean;
}

/**
 * Phase-3 placeholder: a static webview tab ("chat arrives in phase 6") so selection/double-click/Enter
 * routing can be exercised. Marks the session's result as seen while its tab is visible (§6.4).
 */
export class PlaceholderChatPanels implements ChatPanels, vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();

  constructor(
    private readonly store: SessionStore,
    private readonly sessions: SessionService,
    private readonly title: (sessionId: string) => string,
  ) {}

  isOpen(sessionId: string): boolean {
    return this.panels.has(sessionId);
  }

  open(sessionId: string): void {
    if (this.reveal(sessionId, false)) return;
    const panel = vscode.window.createWebviewPanel(
      'soliscodeAiCoder.chat',
      this.title(sessionId),
      vscode.ViewColumn.Active,
      { enableScripts: false, enableFindWidget: false },
    );
    panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>body{font-family:var(--vscode-font-family);color:var(--vscode-descriptionForeground);padding:1em}</style>
</head><body><p>The chat view arrives in phase 6.</p></body></html>`;
    this.panels.set(sessionId, panel);
    panel.onDidDispose(() => this.panels.delete(sessionId));
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) this.markSeen(sessionId);
    });
    this.markSeen(sessionId);
  }

  reveal(sessionId: string, preserveFocus: boolean): boolean {
    const panel = this.panels.get(sessionId);
    if (!panel) return false;
    panel.reveal(undefined, preserveFocus);
    return true;
  }

  private markSeen(sessionId: string): void {
    if (this.store.isUnseen(sessionId)) this.sessions.markViewed(sessionId);
  }

  dispose(): void {
    for (const p of this.panels.values()) p.dispose();
    this.panels.clear();
  }
}
