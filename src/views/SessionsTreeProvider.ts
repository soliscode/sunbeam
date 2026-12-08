import * as vscode from 'vscode';
import { getOtherConfig } from '../model/config';
import { type ChangeKey, type SessionStore } from '../model/SessionStore';
import { type SessionLive } from '../model/types';
import {
  fieldRows,
  harnessName,
  sessionContextValue,
  sessionDescription,
  sessionTitle,
  sessionTooltipLines,
  sortSessions,
  statusOf,
  type FieldKind,
} from './sessionPresentation';

export type SessionsElement =
  | { type: 'session'; sessionId: string }
  | { type: 'field'; sessionId: string; field: FieldKind }
  | { type: 'otherOption'; sessionId: string; optionId: string };

/** Keys whose change can reorder, add, hide or restyle top-level rows. */
const ROOT_KEYS: ReadonlySet<ChangeKey> = new Set([
  'state',
  'record',
  'connection',
  'subagents',
  'pending',
]);

export const INTERNAL_CLICK = 'soliscodeAiCoder.internal.click';
export const CHANGE_SETTING = 'soliscodeAiCoder.changeSetting';
export const COPY_SESSION_ID = 'soliscodeAiCoder.copySessionId';

/**
 * Top-level sessions with their field rows (overview §6.1). Reads only from `SessionStore`. Elements are
 * cached so their identity is stable (needed for `reveal` and targeted refreshes); `TreeItem.id`s are stable
 * so expansion state survives refreshes.
 */
export class SessionsTreeProvider
  implements vscode.TreeDataProvider<SessionsElement>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<SessionsElement | undefined>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly elements = new Map<string, SessionsElement>();
  private readonly disposables: { dispose(): void }[] = [this.changeEmitter];
  private showArchived = false;
  private rootDirty = false;
  private readonly dirtySessions = new Set<string>();
  private lastRootIds = '';

  constructor(
    private readonly store: SessionStore,
    private readonly harnessDisplayName: (harnessId: string) => string | undefined,
    private readonly locale: string | undefined,
  ) {
    this.disposables.push(
      store.onDidChangeSession((c) => {
        if (c.keys.some((k) => ROOT_KEYS.has(k))) this.rootDirty = true;
        else this.dirtySessions.add(c.sessionId);
      }),
      // Fired once after each debounced batch of session changes (and when sessions are removed).
      store.onDidChangeTree(() => {
        this.flush();
      }),
    );
  }

  private flush(): void {
    const rootIds = this.visibleSessions()
      .map((s) => s.id)
      .join('\n');
    if (this.rootDirty || rootIds !== this.lastRootIds) {
      this.changeEmitter.fire(undefined);
    } else {
      for (const id of this.dirtySessions) {
        if (this.store.getSession(id)) this.changeEmitter.fire(this.sessionElement(id));
      }
    }
    this.lastRootIds = rootIds;
    this.rootDirty = false;
    this.dirtySessions.clear();
  }

  setShowArchived(show: boolean): void {
    this.showArchived = show;
    this.refresh();
  }

  get archivedVisible(): boolean {
    return this.showArchived;
  }

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }

  private element(key: string, make: () => SessionsElement): SessionsElement {
    let e = this.elements.get(key);
    if (!e) {
      e = make();
      this.elements.set(key, e);
    }
    return e;
  }

  sessionElement(sessionId: string): SessionsElement {
    return this.element(`s:${sessionId}`, () => ({ type: 'session', sessionId }));
  }

  private fieldElement(sessionId: string, field: FieldKind): SessionsElement {
    return this.element(`f:${sessionId}:${field}`, () => ({ type: 'field', sessionId, field }));
  }

  private optionElement(sessionId: string, optionId: string): SessionsElement {
    return this.element(`o:${sessionId}:${optionId}`, () => ({
      type: 'otherOption',
      sessionId,
      optionId,
    }));
  }

  private visibleSessions(): SessionLive[] {
    const all = this.store.topLevel().filter((s) => this.showArchived || !s.record.archived);
    return sortSessions(this.store, all);
  }

  private harness(session: SessionLive): string {
    return harnessName(session, this.harnessDisplayName(session.record.harnessId));
  }

  getChildren(element?: SessionsElement): SessionsElement[] {
    if (!element) {
      const sessions = this.visibleSessions();
      this.lastRootIds = sessions.map((s) => s.id).join('\n');
      return sessions.map((s) => this.sessionElement(s.id));
    }
    const session = this.store.getSession(element.sessionId);
    if (!session) return [];
    if (element.type === 'session') {
      return fieldRows(session, this.locale).map((r) => this.fieldElement(session.id, r.field));
    }
    if (element.type === 'field' && element.field === 'other') {
      return getOtherConfig(session).map((o) => this.optionElement(session.id, o.option.id));
    }
    return [];
  }

  getParent(element: SessionsElement): SessionsElement | undefined {
    if (element.type === 'session') return undefined;
    if (element.type === 'field') return this.sessionElement(element.sessionId);
    return this.fieldElement(element.sessionId, 'other');
  }

  getTreeItem(element: SessionsElement): vscode.TreeItem {
    const session = this.store.getSession(element.sessionId);
    if (!session) return new vscode.TreeItem('(removed)');
    switch (element.type) {
      case 'session':
        return this.sessionItem(session);
      case 'field':
        return this.fieldItem(session, element.field);
      case 'otherOption':
        return this.optionItem(session, element.optionId);
    }
  }

  private sessionItem(session: SessionLive): vscode.TreeItem {
    const title = sessionTitle(session);
    const harness = this.harness(session);
    const status = statusOf(this.store, session);
    const item = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `session:${session.id}`;
    item.description = sessionDescription(session, harness);
    item.iconPath = new vscode.ThemeIcon(status.icon, new vscode.ThemeColor(status.color));
    item.contextValue = sessionContextValue(this.store, session);
    const tooltip = new vscode.MarkdownString(undefined, true);
    for (const [label, value] of sessionTooltipLines(this.store, session, harness, this.locale)) {
      tooltip.appendMarkdown(`**${label}:** `);
      tooltip.appendText(value);
      tooltip.appendMarkdown('  \n');
    }
    item.tooltip = tooltip;
    item.accessibilityInformation = { label: `${title}, ${status.label}, ${harness}` };
    item.command = { command: INTERNAL_CLICK, title: 'Select', arguments: [session.id] };
    return item;
  }

  private fieldItem(session: SessionLive, field: FieldKind): vscode.TreeItem {
    const row = fieldRows(session, this.locale).find((r) => r.field === field);
    if (!row) return new vscode.TreeItem('(not available)');
    const item = new vscode.TreeItem(
      row.label,
      field === 'other'
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = `field:${session.id}:${field}`;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.contextValue = row.contextValue;
    if (field === 'sessionId') {
      item.command = { command: COPY_SESSION_ID, title: 'Copy', arguments: [session.id] };
    } else if (field === 'cwd') {
      item.resourceUri = vscode.Uri.file(session.record.cwd);
      item.iconPath = vscode.ThemeIcon.Folder;
    } else if (row.config) {
      item.command = {
        command: CHANGE_SETTING,
        title: 'Change',
        arguments: [session.id, row.config.option.id],
      };
    }
    return item;
  }

  private optionItem(session: SessionLive, optionId: string): vscode.TreeItem {
    const view = getOtherConfig(session).find((o) => o.option.id === optionId);
    if (!view) return new vscode.TreeItem('(removed)');
    const item = new vscode.TreeItem(view.option.name, vscode.TreeItemCollapsibleState.None);
    item.id = `option:${session.id}:${optionId}`;
    item.description = view.currentLabel;
    item.tooltip = view.option.description ?? view.option.name;
    item.contextValue = 'soliscodeAiCoder.field.otherOption';
    item.command = { command: CHANGE_SETTING, title: 'Change', arguments: [session.id, optionId] };
    return item;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
