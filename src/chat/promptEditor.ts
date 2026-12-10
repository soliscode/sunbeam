/**
 * The prompt editor panel (#97): the composer's Edit button opens the session's prompt in a webview tab right of
 * the chat tab, in the chat's editor group. Send sends it like the composer and closes the panel; Cancel or
 * closing the tab discards it, and the composer keeps the text it had.
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { type SessionStore } from '../model/SessionStore';
import { turnActive } from '../model/stateDeriver';
import { type Logger } from '../util/logger';
import { composerDisabledReason, nodeTitle } from './chatPresentation';
import { parsePromptMessage } from './webviewMessages';
import {
  isPromptFormat,
  type PromptEditorStatus,
  type PromptFormatId,
  type PromptHostMessage,
  type PromptWebviewMessage,
  type RenderedPromptEditor,
} from './webview/promptEditorProtocol';

const PROMPT_EDITOR_VIEW_TYPE = 'sunbeam.promptEditor';
const FORMAT_SETTING = 'chat.promptFormat';

/** What the prompt editor needs from the chat tabs. */
export interface PromptTarget {
  /**
   * Sends a prompt like the composer's Send (with the composer's attachments) and empties the composer; with
   * `steer`, into the running turn like its Steer button (#84).
   */
  sendPrompt(sessionId: string, text: string, steer?: boolean): void;
  /** Replaces the composer's text; with `onlyIfEmpty`, only when nothing is typed there. */
  setInput(sessionId: string, text: string, options?: { onlyIfEmpty?: boolean }): void;
  /** The editor group of the session's chat tab, if it is open. */
  chatColumn(sessionId: string): vscode.ViewColumn | undefined;
  /** Shows the session's chat tab, if it is open. */
  reveal(sessionId: string, preserveFocus: boolean): boolean;
}

export interface PromptEditorDeps {
  store: SessionStore;
  target: PromptTarget;
  extensionUri: vscode.Uri;
  log: Logger;
  /** The mic button (#89): starts or finishes dictation into this editor. */
  dictate?(sessionId: string): Promise<void>;
  /** Integration tests: the webview reports what it shows and accepts `test*` messages. */
  testMode?: boolean | undefined;
}

/** The format the last panel used (`sunbeam.chat.promptFormat`). */
function lastFormat(): PromptFormatId {
  const value = vscode.workspace.getConfiguration('sunbeam').get<string>(FORMAT_SETTING);
  return isPromptFormat(value) ? value : 'markdown';
}

function editorHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'promptEditor.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'promptEditor.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    // CodeMirror adds its styles as constructable style sheets, or a <style> element with this nonce.
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" nonce="${nonce}" href="${style.toString()}">
<title>Prompt</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

/** One open prompt panel. */
class PromptPanel {
  ready = false;
  /** Sent or cancelled: closing must not touch the composer. */
  done = false;
  /** Dictation into this editor is running (#89); re-sent when the webview reloads. */
  dictating = false;
  rendered: RenderedPromptEditor | undefined;
  private readonly testMessages = new Map<number, PromptHostMessage>();
  private testSeq = 0;

  constructor(
    readonly sessionId: string,
    readonly panel: vscode.WebviewPanel,
    /** The text to start with: the composer's, or the one saved before a window reload. */
    private readonly text: string,
    private readonly format: PromptFormatId,
    /** The composer's text when Edit was clicked (empty after a reload: unknown). */
    readonly original: string,
  ) {}

  post(message: PromptHostMessage): void {
    if (!this.ready) return;
    void this.panel.webview.postMessage(message);
  }

  init(status: PromptEditorStatus, testMode: boolean): void {
    this.post({
      type: 'init',
      sessionId: this.sessionId,
      text: this.text,
      format: this.format,
      status,
      testMode,
    });
    if (this.dictating) this.post({ type: 'dictation', active: true });
    for (const pending of this.testMessages.values()) this.post(pending);
  }

  sendTest(
    message:
      | { type: 'testClick'; selector: string }
      | { type: 'testSetText'; text: string; from: number; to: number }
      | { type: 'testKey'; key: string; mod: boolean }
      | { type: 'testFormat'; format: PromptFormatId },
  ): void {
    const full: PromptHostMessage = { ...message, seq: ++this.testSeq };
    this.testMessages.set(full.seq, full);
    this.post(full);
  }

  acknowledged(seq: number): void {
    this.testMessages.delete(seq);
  }
}

export class PromptEditors implements vscode.Disposable {
  private readonly panels = new Map<string, PromptPanel>();
  private readonly disposables: { dispose(): void }[] = [];

  constructor(private readonly deps: PromptEditorDeps) {
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(PROMPT_EDITOR_VIEW_TYPE, {
        deserializeWebviewPanel: (panel, state: unknown) => {
          this.restore(panel, state);
          return Promise.resolve();
        },
      }),
      // The editor's own shortcuts (Cmd+B, Cmd+Z, …) also reach the workbench: these keybindings swallow them.
      vscode.commands.registerCommand('sunbeam.promptEditor.handledInWebview', () => undefined),
      deps.store.onDidChangeSession((c) => {
        const panel = this.panels.get(c.sessionId);
        if (panel) this.updateStatus(panel);
      }),
      deps.store.onDidChangeTree(() => {
        for (const panel of this.panels.values()) this.updateStatus(panel);
      }),
    );
  }

  /** Opens the session's prompt panel with `text` right of its chat tab, or reveals the open one. */
  openEditor(sessionId: string, text: string): Promise<void> {
    const open = this.panels.get(sessionId);
    if (open) {
      open.panel.reveal(undefined, false);
      return Promise.resolve();
    }
    // The chat tab is the active one when Edit is clicked, so the new tab opens just right of it.
    const column = this.deps.target.chatColumn(sessionId) ?? vscode.ViewColumn.Active;
    const panel = vscode.window.createWebviewPanel(
      PROMPT_EDITOR_VIEW_TYPE,
      this.title(sessionId),
      { viewColumn: column, preserveFocus: false },
      this.panelOptions(),
    );
    this.adopt(sessionId, panel, text, lastFormat(), text);
    return Promise.resolve();
  }

  private panelOptions(): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return {
      enableScripts: true,
      // Small, and its text must survive switching back to the chat tab.
      retainContextWhenHidden: true,
      enableFindWidget: true,
      localResourceRoots: [vscode.Uri.joinPath(this.deps.extensionUri, 'dist')],
    };
  }

  private title(sessionId: string): string {
    return `Prompt: ${nodeTitle(this.deps.store, sessionId)}`;
  }

  private adopt(
    sessionId: string,
    panel: vscode.WebviewPanel,
    text: string,
    format: PromptFormatId,
    original: string,
  ): PromptPanel {
    const dist = vscode.Uri.joinPath(this.deps.extensionUri, 'dist');
    panel.webview.options = this.panelOptions();
    panel.webview.html = editorHtml(panel.webview, dist, randomBytes(16).toString('base64'));
    const prompt = new PromptPanel(sessionId, panel, text, format, original);
    this.panels.set(sessionId, prompt);
    const subscription = panel.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parsePromptMessage(raw);
      if (!msg) {
        this.deps.log.warn(`Ignored an invalid prompt editor message for ${sessionId}`);
        return;
      }
      this.handle(prompt, msg);
    });
    panel.onDidDispose(() => {
      subscription.dispose();
      if (this.panels.get(sessionId) === prompt) this.panels.delete(sessionId);
      // Closed without Send: the editor's text is dropped; the composer keeps (or gets back) what it had.
      if (!prompt.done && prompt.original.trim())
        this.deps.target.setInput(sessionId, prompt.original, { onlyIfEmpty: true });
    });
    return prompt;
  }

  /** Restores a panel after a window reload, from the webview state (session id, text, format). */
  private restore(panel: vscode.WebviewPanel, state: unknown): void {
    const s = typeof state === 'object' && state !== null ? (state as Record<string, unknown>) : {};
    const sessionId = typeof s['sessionId'] === 'string' ? s['sessionId'] : undefined;
    if (!sessionId || !this.deps.store.getSession(sessionId) || this.panels.has(sessionId)) {
      panel.dispose();
      return;
    }
    const text = typeof s['text'] === 'string' ? s['text'] : '';
    const format = isPromptFormat(s['format']) ? s['format'] : lastFormat();
    panel.title = this.title(sessionId);
    this.adopt(sessionId, panel, text, format, '');
  }

  private status(sessionId: string): PromptEditorStatus {
    const session = this.deps.store.getSession(sessionId);
    if (!session)
      return { title: sessionId, canSend: false, disabledReason: 'This session no longer exists.' };
    const reason = composerDisabledReason(session);
    return {
      title: nodeTitle(this.deps.store, sessionId),
      canSend: reason === undefined,
      canSteer:
        reason === undefined && session.capabilities?.steering === true && turnActive(session),
      disabledReason: reason,
    };
  }

  private updateStatus(prompt: PromptPanel): void {
    prompt.post({ type: 'status', status: this.status(prompt.sessionId) });
    if (this.deps.store.get(prompt.sessionId)) prompt.panel.title = this.title(prompt.sessionId);
  }

  private handle(prompt: PromptPanel, msg: PromptWebviewMessage): void {
    const { sessionId } = prompt;
    switch (msg.type) {
      case 'ready':
        prompt.ready = true;
        prompt.init(this.status(sessionId), this.deps.testMode === true);
        return;
      case 'send': {
        // The webview disables Send while it cannot send; check again, the state may have changed since.
        const status = this.status(sessionId);
        if (!status.canSend) {
          void vscode.window.showWarningMessage(
            `Can't send the prompt. ${status.disabledReason ?? ''}`.trim(),
          );
          prompt.post({ type: 'status', status });
          return;
        }
        if (!msg.text.trim()) return;
        prompt.done = true;
        this.deps.target.sendPrompt(sessionId, msg.text, msg.steer === true);
        prompt.panel.dispose();
        this.deps.target.reveal(sessionId, false);
        return;
      }
      case 'cancel':
        prompt.panel.dispose();
        this.deps.target.reveal(sessionId, false);
        return;
      case 'dictate':
        if (this.deps.dictate) void this.deps.dictate(sessionId);
        return;
      case 'setFormat':
        void vscode.workspace
          .getConfiguration('sunbeam')
          .update(FORMAT_SETTING, msg.format, vscode.ConfigurationTarget.Global);
        return;
      case 'testAck':
        prompt.acknowledged(msg.seq);
        return;
      case 'rendered':
        if (this.deps.testMode) {
          const { type: _type, ...rendered } = msg;
          prompt.rendered = rendered;
        }
        return;
    }
  }

  // ---------------- dictation (#89) ----------------

  /** The editor group of the session's prompt editor, if it is open. */
  column(sessionId: string): vscode.ViewColumn | undefined {
    return this.panels.get(sessionId)?.panel.viewColumn;
  }

  /** Inserts dictated text at the editor's cursor. */
  insertText(sessionId: string, text: string): void {
    this.panels.get(sessionId)?.post({ type: 'insertText', text });
  }

  setDictating(sessionId: string, active: boolean): void {
    const prompt = this.panels.get(sessionId);
    if (!prompt) return;
    prompt.dictating = active;
    prompt.post({ type: 'dictation', active });
  }

  /** Shows the session's prompt editor with focus; false when it is not open. */
  reveal(sessionId: string): boolean {
    const prompt = this.panels.get(sessionId);
    prompt?.panel.reveal(undefined, false);
    return prompt !== undefined;
  }

  // ---------------- test seams ----------------

  panelFor(sessionId: string): vscode.WebviewPanel | undefined {
    return this.panels.get(sessionId)?.panel;
  }

  rendered(sessionId: string): RenderedPromptEditor | undefined {
    return this.panels.get(sessionId)?.rendered;
  }

  testClick(sessionId: string, selector: string): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testClick', selector });
  }

  /** Sets the editor's text and selects `from`–`to` (default: the caret at the end). */
  testSetText(sessionId: string, text: string, from = text.length, to = from): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testSetText', text, from, to });
  }

  /** A key pressed in the editor, with Cmd (macOS) or Ctrl when `mod`. */
  testKey(sessionId: string, key: string, mod: boolean): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testKey', key, mod });
  }

  /** Picks a format in the toolbar's list. */
  testFormat(sessionId: string, format: PromptFormatId): void {
    this.panels.get(sessionId)?.sendTest({ type: 'testFormat', format });
  }

  dispose(): void {
    for (const p of [...this.panels.values()]) {
      p.done = true;
      p.panel.dispose();
    }
    this.panels.clear();
    for (const d of this.disposables) d.dispose();
  }
}
