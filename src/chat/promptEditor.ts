import * as vscode from 'vscode';
import { type SessionStore } from '../model/SessionStore';
import { composerDisabledReason, nodeTitle } from './chatPresentation';
import { PROMPT_SCHEME, promptFileName, promptPath, sessionOfPromptPath } from './promptPaths';

/** What the prompt editor needs from the chat tabs. */
export interface PromptTarget {
  /** Sends a prompt like the composer's Send (with the composer's attachments) and empties the composer. */
  sendPrompt(sessionId: string, text: string): void;
  /** Replaces the composer's text; with `onlyIfEmpty`, only when nothing is typed there. */
  setInput(sessionId: string, text: string, options?: { onlyIfEmpty?: boolean }): void;
}

interface FileEntry {
  data: Uint8Array;
  ctime: number;
  mtime: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * In-memory documents of the `sunbeam-prompt:` scheme. A save by VS Code (Cmd/Ctrl+S, or "Save" when a changed
 * prompt editor is closed) is the user keeping the text: `onSave` puts it into the composer.
 */
class PromptFiles implements vscode.FileSystemProvider {
  private readonly files = new Map<string, FileEntry>();
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;

  constructor(
    private readonly sessionExists: (sessionId: string) => boolean,
    private readonly onSave: (uri: vscode.Uri, text: string) => void,
  ) {}

  /** Sets a document's content without counting as a save. */
  set(uri: vscode.Uri, text: string): void {
    const now = Date.now();
    const existing = this.files.get(uri.path);
    this.files.set(uri.path, {
      data: encoder.encode(text),
      ctime: existing?.ctime ?? now,
      mtime: now,
    });
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  forget(uri: vscode.Uri): void {
    this.files.delete(uri.path);
  }

  /**
   * The entry for `uri`. A prompt editor restored after a window reload asks for a document this window never
   * had: it starts empty while its session exists.
   */
  private entry(uri: vscode.Uri): FileEntry {
    const existing = this.files.get(uri.path);
    if (existing) return existing;
    const sessionId = sessionOfPromptPath(uri.path);
    if (!sessionId || !this.sessionExists(sessionId))
      throw vscode.FileSystemError.FileNotFound(uri);
    const now = Date.now();
    const created = { data: new Uint8Array(), ctime: now, mtime: now };
    this.files.set(uri.path, created);
    return created;
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    if (sessionOfPromptPath(uri.path) === undefined)
      return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    const entry = this.entry(uri);
    return {
      type: vscode.FileType.File,
      ctime: entry.ctime,
      mtime: entry.mtime,
      size: entry.data.byteLength,
    };
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(): void {
    // Directories are implied by the paths.
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return this.entry(uri).data;
  }

  writeFile(uri: vscode.Uri, content: Uint8Array): void {
    const sessionId = sessionOfPromptPath(uri.path);
    if (!sessionId) throw vscode.FileSystemError.NoPermissions(uri);
    const now = Date.now();
    const existing = this.files.get(uri.path);
    this.files.set(uri.path, { data: content, ctime: existing?.ctime ?? now, mtime: now });
    this.onSave(uri, decoder.decode(content));
  }

  delete(uri: vscode.Uri): void {
    this.files.delete(uri.path);
  }

  rename(oldUri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(oldUri);
  }

  dispose(): void {
    this.changes.dispose();
  }
}

/** An open prompt editor's document. */
interface OpenPrompt {
  sessionId: string;
  /** The composer's text when the editor opened. */
  original: string;
  /** Saved (kept in the composer) or sent: closing it must not touch the composer. */
  done: boolean;
}

/**
 * The rich prompt editor (#94): the composer's Edit button opens the prompt in a Markdown text editor beside the
 * chat, one per session. Send (status bar item, Cmd/Ctrl+Enter) sends it like the composer and closes the editor;
 * closing a changed editor asks VS Code's own Save / Don't Save: Save keeps the text in the composer.
 */
export class PromptEditors implements vscode.Disposable {
  private readonly files: PromptFiles;
  private readonly open = new Map<string /* uri */, OpenPrompt>();
  private readonly statusItem: vscode.StatusBarItem;
  private statusShown = false;
  private statusTooltip = '';
  private seq = 0;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(
    private readonly deps: {
      store: SessionStore;
      target: PromptTarget;
    },
  ) {
    this.files = new PromptFiles(
      (id) => deps.store.getSession(id) !== undefined,
      (uri, text) => {
        this.saved(uri, text);
      },
    );
    this.statusItem = vscode.window.createStatusBarItem(
      'sunbeam.sendPrompt',
      vscode.StatusBarAlignment.Left,
      1000,
    );
    this.statusItem.name = 'Sunbeam: Send Prompt';
    this.statusItem.text = '$(send) Send Prompt';
    this.statusItem.command = 'sunbeam.sendPrompt';
    this.disposables.push(
      this.files,
      this.statusItem,
      vscode.workspace.registerFileSystemProvider(PROMPT_SCHEME, this.files, {
        isCaseSensitive: true,
      }),
      vscode.commands.registerCommand('sunbeam.sendPrompt', () => this.send()),
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.updateStatus();
      }),
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        for (const tab of e.closed) this.tabClosed(tab);
      }),
      deps.store.onDidChangeSession((c) => {
        if (c.keys.includes('title')) this.updateStatus();
      }),
    );
    this.updateStatus();
  }

  /** Opens the session's prompt editor beside the chat with `text`, or focuses the one already open. */
  async openEditor(sessionId: string, text: string): Promise<void> {
    const existing = this.tabsOf(sessionId)[0];
    if (existing && existing.input instanceof vscode.TabInputText) {
      await vscode.window.showTextDocument(existing.input.uri, {
        viewColumn: existing.group.viewColumn,
        preview: false,
      });
      return;
    }
    const name = promptFileName(nodeTitle(this.deps.store, sessionId));
    const uri = vscode.Uri.from({
      scheme: PROMPT_SCHEME,
      path: promptPath(sessionId, ++this.seq, name),
    });
    this.files.set(uri, text);
    this.open.set(uri.toString(), { sessionId, original: text, done: false });
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.Beside,
      preview: false,
    });
  }

  /** Test seam: the session's prompt editor tabs. */
  tabsOf(sessionId: string): vscode.Tab[] {
    return vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter(
        (t) =>
          t.input instanceof vscode.TabInputText &&
          t.input.uri.scheme === PROMPT_SCHEME &&
          sessionOfPromptPath(t.input.uri.path) === sessionId,
      );
  }

  /** Test seam: the Send status bar item while it is shown. */
  get statusBar(): { text: string; tooltip: string } | undefined {
    return this.statusShown
      ? { text: this.statusItem.text, tooltip: this.statusTooltip }
      : undefined;
  }

  private activePrompt(): { editor: vscode.TextEditor; sessionId: string } | undefined {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme !== PROMPT_SCHEME) return undefined;
    const sessionId = sessionOfPromptPath(editor.document.uri.path);
    return sessionId ? { editor, sessionId } : undefined;
  }

  private updateStatus(): void {
    const active = this.activePrompt();
    if (!active) {
      this.statusItem.hide();
      this.statusShown = false;
      return;
    }
    const keys = process.platform === 'darwin' ? 'Cmd+Enter' : 'Ctrl+Enter';
    this.statusTooltip = `Send the prompt to ${nodeTitle(this.deps.store, active.sessionId)} (${keys})`;
    this.statusItem.tooltip = this.statusTooltip;
    this.statusItem.show();
    this.statusShown = true;
  }

  /** Send: the active prompt editor's text goes to its session like the composer's Send, then it closes. */
  private async send(): Promise<void> {
    const active = this.activePrompt();
    if (!active) return;
    const { editor, sessionId } = active;
    const session = this.deps.store.getSession(sessionId);
    if (!session) {
      void vscode.window.showWarningMessage(
        'This session no longer exists. The prompt stays in the editor.',
      );
      return;
    }
    const reason = composerDisabledReason(session);
    if (reason) {
      void vscode.window.showWarningMessage(`Can't send the prompt. ${reason}`);
      return;
    }
    const doc = editor.document;
    const text = doc.getText();
    if (!text.trim()) {
      void vscode.window.showInformationMessage('The prompt is empty.');
      return;
    }
    const entry = this.open.get(doc.uri.toString());
    if (entry) entry.done = true;
    this.deps.target.sendPrompt(sessionId, text);
    await this.closeWithoutSaving(doc);
  }

  /** Closes the document's tabs without VS Code's save question: the file gets the text, then the editor reverts. */
  private async closeWithoutSaving(doc: vscode.TextDocument): Promise<void> {
    if (doc.isDirty) {
      this.files.set(doc.uri, doc.getText());
      await vscode.window.showTextDocument(doc, { preview: false });
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter(
        (t) =>
          t.input instanceof vscode.TabInputText && t.input.uri.toString() === doc.uri.toString(),
      );
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
  }

  /** VS Code saved the prompt (Cmd/Ctrl+S, or Save when closing): the text replaces the composer's. */
  private saved(uri: vscode.Uri, text: string): void {
    const sessionId = sessionOfPromptPath(uri.path);
    if (!sessionId) return;
    const entry = this.open.get(uri.toString());
    if (entry) entry.done = true;
    this.deps.target.setInput(sessionId, text);
  }

  /**
   * A prompt editor closed without Send or Save (unchanged, or Don't Save): the composer keeps what it had. Its
   * text may have been dropped while the chat was hidden, so the original comes back if the composer is empty.
   */
  private tabClosed(tab: vscode.Tab): void {
    if (!(tab.input instanceof vscode.TabInputText) || tab.input.uri.scheme !== PROMPT_SCHEME)
      return;
    const uri = tab.input.uri;
    const stillOpen = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .some(
        (t) => t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri.toString(),
      );
    if (stillOpen) return;
    const entry = this.open.get(uri.toString());
    this.open.delete(uri.toString());
    this.files.forget(uri);
    if (entry && !entry.done && entry.original.trim())
      this.deps.target.setInput(entry.sessionId, entry.original, { onlyIfEmpty: true });
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}
