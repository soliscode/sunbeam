import * as vscode from 'vscode';

/** Query marker on Info Panel file URIs, so these decorations never leak into the Explorer or SCM. */
const INFO_URI_QUERY = 'soliscodeAiCoder';

const COLORS: Record<string, string> = {
  A: 'gitDecoration.addedResourceForeground',
  M: 'gitDecoration.modifiedResourceForeground',
  D: 'gitDecoration.deletedResourceForeground',
  R: 'gitDecoration.renamedResourceForeground',
  C: 'gitDecoration.addedResourceForeground',
  U: 'gitDecoration.untrackedResourceForeground',
};

const NAMES: Record<string, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  U: 'Untracked',
};

/** Info Panel file URI: the file plus a query that scopes decorations to the panel's rows. */
export function infoFileUri(nodeId: string, filePath: string): vscode.Uri {
  return vscode.Uri.file(filePath).with({
    query: `${INFO_URI_QUERY}=${encodeURIComponent(nodeId)}`,
  });
}

/**
 * Git status letters (A/M/D/R/U with git decoration colors) on Modified Files rows (overview §6.2). Only
 * URIs created by `infoFileUri` are decorated.
 */
export class InfoFileDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly letters = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private readonly registration = vscode.window.registerFileDecorationProvider(this);

  /** Replaces the letters for one node's rows. */
  set(nodeId: string, entries: Iterable<[string, string]>): void {
    const changed: vscode.Uri[] = [];
    const prefix = `${INFO_URI_QUERY}=${encodeURIComponent(nodeId)}`;
    for (const key of [...this.letters.keys()]) {
      if (key.endsWith(prefix)) {
        this.letters.delete(key);
        changed.push(vscode.Uri.parse(key));
      }
    }
    for (const [filePath, letter] of entries) {
      const uri = infoFileUri(nodeId, filePath);
      this.letters.set(uri.toString(), letter);
      changed.push(uri);
    }
    if (changed.length) this.emitter.fire(changed);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (!uri.query.startsWith(`${INFO_URI_QUERY}=`)) return undefined;
    const letter = this.letters.get(uri.toString());
    if (!letter) return undefined;
    return new vscode.FileDecoration(
      letter,
      NAMES[letter] ?? letter,
      new vscode.ThemeColor(COLORS[letter] ?? 'gitDecoration.modifiedResourceForeground'),
    );
  }

  dispose(): void {
    this.registration.dispose();
    this.emitter.dispose();
  }
}
