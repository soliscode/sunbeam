import * as vscode from 'vscode';
import { errorMessage, type Logger } from '../util/logger';

/**
 * Voice dictation for the composer and the prompt editor (#89). Webviews get no microphone and VS Code's speech
 * engine is not exposed to extensions, so this bridges to VS Code's own Editor Dictation: a scratch text editor
 * opens in the chat's group, dictation types into it, and Insert into Chat moves the text to the draft. The audio
 * goes wherever VS Code's dictation is set up to send it (VS Code Speech on the device, or VS Code's built-in
 * dictation, whose `mai` backend is a cloud service); Sunbeam never sees audio.
 */

/** Where the dictated text goes. */
export interface DictationTarget {
  kind: 'chat' | 'promptEditor';
  sessionId: string;
}

/** What the dictation needs from the chat tabs and prompt editors. */
interface DictationSurface {
  /** The editor group of the target's panel, if it is open. */
  column(target: DictationTarget): vscode.ViewColumn | undefined;
  /** Inserts `text` at the cursor of the target's draft. */
  insertText(target: DictationTarget, text: string): void;
  /** Shows the target's panel again, with focus. */
  reveal(target: DictationTarget): void;
  /** The mic button's state. */
  setDictating(target: DictationTarget, active: boolean): void;
}

export interface DictationDeps {
  surface: DictationSurface;
  log: Logger;
}

/** VS Code's Editor Dictation commands (replaced in tests: the test VS Code has no speech engine). */
export interface EditorDictation {
  start(): Thenable<unknown>;
  stop(): Thenable<unknown>;
}

const DICTATING_CONTEXT = 'sunbeam.dictating';
/** The scratch editor's name; the title-bar menus match it with `resourceFilename`. */
const DICTATION_DOCUMENT = 'Sunbeam Dictation';
const SPEECH_EXTENSION = 'ms-vscode.vscode-speech';

const editorDictation: EditorDictation = {
  start: () => vscode.commands.executeCommand('workbench.action.editorDictation.start'),
  stop: () => vscode.commands.executeCommand('workbench.action.editorDictation.stop'),
};

function sameTarget(a: DictationTarget, b: DictationTarget): boolean {
  return a.kind === b.kind && a.sessionId === b.sessionId;
}

export class Dictation implements vscode.Disposable {
  /** The dictation in progress; one at a time (Editor Dictation itself runs in one editor at a time). */
  private current: { target: DictationTarget; uri: vscode.Uri } | undefined;
  private readonly disposables: { dispose(): void }[] = [];
  /** Test seam. */
  editorDictation: EditorDictation = editorDictation;

  constructor(private readonly deps: DictationDeps) {
    this.disposables.push(
      vscode.commands.registerCommand('sunbeam.dictation.insert', () => this.finish(true)),
      vscode.commands.registerCommand('sunbeam.dictation.cancel', () => this.finish(false)),
      // Closing the scratch editor cancels.
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        const current = this.current;
        if (!current) return;
        const closed = e.closed.some(
          (t) =>
            t.input instanceof vscode.TabInputText &&
            t.input.uri.toString() === current.uri.toString(),
        );
        if (closed) this.end();
      }),
    );
  }

  get active(): DictationTarget | undefined {
    return this.current?.target;
  }

  /** The mic button: starts dictating for `target`, or inserts when it is already dictating there. */
  async toggle(target: DictationTarget): Promise<void> {
    const current = this.current;
    if (current) {
      if (sameTarget(current.target, target)) {
        await this.finish(true);
        return;
      }
      await vscode.window.showTextDocument(current.uri, { preview: false });
      void vscode.window.showInformationMessage(
        'Finish the dictation in progress first: Insert into Chat or Cancel.',
      );
      return;
    }
    await this.start(target);
  }

  private async start(target: DictationTarget): Promise<void> {
    if (!this.available()) {
      void this.explainUnavailable();
      return;
    }
    const uri = vscode.Uri.from({ scheme: 'untitled', path: DICTATION_DOCUMENT });
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document, {
      viewColumn: this.deps.surface.column(target) ?? vscode.ViewColumn.Active,
      preview: false,
      preserveFocus: false,
    });
    // A scratch document left over from an earlier dictation starts empty.
    if (document.getText()) await this.clear(editor.document);
    this.current = { target, uri: document.uri };
    await vscode.commands.executeCommand('setContext', DICTATING_CONTEXT, true);
    this.deps.surface.setDictating(target, true);
    // Not awaited: the command resolves only when dictation ends (and never without a speech engine).
    this.editorDictation.start().then(undefined, async (err: unknown) => {
      this.deps.log.warn(`Editor Dictation did not start: ${errorMessage(err)}`);
      if (this.current?.uri.toString() !== uri.toString()) return;
      await this.finish(false);
      void this.explainUnavailable();
    });
  }

  /** Ends the dictation; with `insert`, the scratch editor's text goes into the target's draft. */
  private async finish(insert: boolean): Promise<void> {
    const current = this.current;
    if (!current) return;
    try {
      await this.editorDictation.stop();
    } catch {
      // Not dictating any more (stopped by silence, Escape or a focus change).
    }
    const document = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === current.uri.toString(),
    );
    const text = document?.getText().trim() ?? '';
    this.end();
    if (document) await this.close(document);
    if (insert && text) this.deps.surface.insertText(current.target, text);
    this.deps.surface.reveal(current.target);
  }

  /** Forgets the dictation (idempotent): context key and mic button. */
  private end(): void {
    const current = this.current;
    if (!current) return;
    this.current = undefined;
    void vscode.commands.executeCommand('setContext', DICTATING_CONTEXT, false);
    this.deps.surface.setDictating(current.target, false);
  }

  /** Closes the scratch editor without a save prompt: an empty untitled document is not dirty. */
  private async close(document: vscode.TextDocument): Promise<void> {
    await this.clear(document);
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter(
        (t) =>
          t.input instanceof vscode.TabInputText &&
          t.input.uri.toString() === document.uri.toString(),
      );
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
  }

  private async clear(document: vscode.TextDocument): Promise<void> {
    if (!document.getText()) return;
    const edit = new vscode.WorkspaceEdit();
    edit.delete(
      document.uri,
      new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
    );
    await vscode.workspace.applyEdit(edit);
  }

  /**
   * Whether Editor Dictation can be expected to work. VS Code's context keys that say so are not readable by
   * extensions, so this only rules out the clear cases; a failed start is reported too.
   */
  private available(): boolean {
    if (vscode.extensions.getExtension(SPEECH_EXTENSION)) return true;
    return vscode.workspace.getConfiguration('dictation').get<boolean>('enabled') !== false;
  }

  private async explainUnavailable(): Promise<void> {
    const install = 'Install VS Code Speech';
    const settings = 'Dictation Settings';
    const picked = await vscode.window.showInformationMessage(
      'Dictation uses VS Code’s Editor Dictation, which is not available. Install the VS Code Speech ' +
        'extension (runs on your device) or turn on VS Code’s dictation in the settings.',
      install,
      settings,
    );
    if (picked === install)
      await vscode.commands.executeCommand('extension.open', SPEECH_EXTENSION);
    else if (picked === settings)
      await vscode.commands.executeCommand('workbench.action.openSettings', 'dictation');
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
