/**
 * The Prompt Library view (#131, TreeView `sunbeam.prompts` under AI Sessions): every prompt with where it comes
 * from, plus repository prompts that are not used and why. Add, Edit (a click), Delete (not for required prompts,
 * with confirmation) and Open Prompt File (repository prompts).
 */
import * as vscode from 'vscode';
import { type PromptLibrary } from '../prompts/PromptLibrary';
import { ignoredRow, promptRow, type PromptRow } from '../prompts/presentation';
import { type PromptLibraryEditors } from './PromptLibraryEditors';
import { type Prompter } from './Prompter';

const VIEW_ID = 'sunbeam.prompts';

export interface PromptLibraryPanelDeps {
  library: PromptLibrary;
  editors: PromptLibraryEditors;
  prompter(): Prompter;
}

/** A row; `file` for repository prompts and ignored files. */
interface PromptElement {
  row: PromptRow;
  file?: string | undefined;
}

export class PromptLibraryPanel
  implements vscode.TreeDataProvider<PromptElement>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<PromptElement | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly treeView: vscode.TreeView<PromptElement>;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(private readonly deps: PromptLibraryPanelDeps) {
    this.treeView = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
    this.disposables.push(
      this.changed,
      this.treeView,
      deps.library.onDidChange(() => {
        this.changed.fire(undefined);
      }),
      vscode.commands.registerCommand('sunbeam.prompts.add', () => {
        deps.editors.open();
      }),
      vscode.commands.registerCommand('sunbeam.prompts.edit', (arg?: unknown) => {
        const id = this.idOf(arg);
        if (id) deps.editors.open(id);
      }),
      vscode.commands.registerCommand('sunbeam.prompts.delete', (arg?: unknown) =>
        this.delete(this.idOf(arg)),
      ),
      vscode.commands.registerCommand('sunbeam.prompts.openFile', async (arg?: unknown) => {
        const file = this.fileOf(arg);
        if (file) await vscode.window.showTextDocument(vscode.Uri.file(file));
      }),
    );
  }

  /** The rows, in order (tests). */
  elements(): PromptElement[] {
    const lib = this.deps.library.current();
    return [
      ...lib.prompts.map((p) => ({ row: promptRow(p, lib), file: p.file })),
      ...lib.ignored.map((i) => ({ row: ignoredRow(i), file: i.file })),
    ];
  }

  getChildren(element?: PromptElement): PromptElement[] {
    return element ? [] : this.elements();
  }

  getTreeItem(element: PromptElement): vscode.TreeItem {
    const { row } = element;
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = row.id;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.iconPath = new vscode.ThemeIcon(row.icon);
    item.contextValue = row.contextValue;
    item.command =
      row.contextValue === 'sunbeam.prompt.ignored'
        ? { command: 'sunbeam.prompts.openFile', title: 'Open Prompt File', arguments: [element] }
        : { command: 'sunbeam.prompts.edit', title: 'Edit Prompt', arguments: [element] };
    return item;
  }

  private idOf(arg: unknown): string | undefined {
    if (typeof arg === 'string') return arg;
    const row = (arg as PromptElement | undefined)?.row;
    return row && row.contextValue !== 'sunbeam.prompt.ignored' ? row.id : undefined;
  }

  private fileOf(arg: unknown): string | undefined {
    return (arg as PromptElement | undefined)?.file;
  }

  /** Deletes a prompt after the user confirmed; a repository prompt's file goes to the trash. */
  async delete(id: string | undefined): Promise<void> {
    const prompt = id === undefined ? undefined : this.deps.library.get(id);
    if (!prompt) return;
    if (prompt.required) {
      void vscode.window.showInformationMessage(
        `"${prompt.name}" is required by Sunbeam and cannot be deleted. You can edit it instead.`,
      );
      return;
    }
    const detail =
      prompt.source === 'workspace' && prompt.file
        ? `Its file ${vscode.workspace.asRelativePath(prompt.file)} is moved to the trash.`
        : prompt.source === 'builtin'
          ? 'It is a built-in prompt; it does not come back unless you add it again.'
          : 'It is removed from your prompt library.';
    const ok = await this.deps
      .prompter()
      .confirm(`Delete the prompt "${prompt.name}"?`, detail, 'Delete');
    if (!ok) return;
    try {
      await this.deps.library.delete(prompt.id);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Could not delete "${prompt.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
