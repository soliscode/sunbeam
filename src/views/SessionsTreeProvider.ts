import * as vscode from 'vscode';
import { type ChangeKey, type SessionStore } from '../model/SessionStore';
import { type SessionLive } from '../model/types';
import {
  fieldRows,
  harnessName,
  otherSettings,
  quotaRows,
  sessionContextValue,
  sessionDescription,
  sessionTitle,
  sessionTooltipLines,
  statusIconFile,
  statusOf,
  type FieldIcon,
  type FieldKind,
  type StatusPresentation,
} from './sessionPresentation';
import { orderSessions } from './sessionOrder';
import {
  containingFolder,
  defaultViewState,
  groupOf,
  groupSessions,
  matchesFilter,
  type SessionGroup,
  type SessionsViewState,
} from './sessionFilters';

export type SessionsElement =
  | { type: 'group'; key: string }
  | { type: 'session'; sessionId: string }
  | { type: 'field'; sessionId: string; field: FieldKind }
  | { type: 'otherOption'; sessionId: string; optionId: string }
  /** One quota meter (or meter-less pool) under Account Limits (#51); `key` from `QuotaRow.key`. */
  | { type: 'quota'; sessionId: string; key: string };

/** Keys whose change can reorder, add, hide or restyle top-level rows. */
const ROOT_KEYS: ReadonlySet<ChangeKey> = new Set([
  'state',
  'record',
  'connection',
  'subagents',
  'pending',
]);

export const INTERNAL_CLICK = 'sunbeam.internal.click';
export const CHANGE_SETTING = 'sunbeam.changeSetting';
export const COPY_SESSION_ID = 'sunbeam.copySessionId';

/**
 * Top-level sessions with their field rows (overview §6.1). Reads only from `SessionStore`. Elements are
 * cached so their identity is stable (needed for `reveal` and targeted refreshes); `TreeItem.id`s are stable
 * so expansion state survives refreshes.
 */
export class SessionsTreeProvider
  implements vscode.TreeDataProvider<SessionsElement>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    SessionsElement | SessionsElement[] | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly elements = new Map<string, SessionsElement>();
  private readonly disposables: { dispose(): void }[] = [this.changeEmitter];
  private showArchived = false;
  private viewState: SessionsViewState = defaultViewState();
  private rootDirty = false;
  private readonly dirtySessions = new Set<string>();
  private lastRootIds = '';
  /** The manual order (#98): session ids. */
  private order: readonly string[] = [];
  /** Agent icons for the Model row (#98), by harness id; `null` while loading or when there is none. */
  private readonly harnessIcons = new Map<string, vscode.IconPath | null>();

  constructor(
    private readonly store: SessionStore,
    private readonly harnessDisplayName: (harnessId: string) => string | undefined,
    private readonly locale: string | undefined,
    /** Extension root, for the colored status icons; without it the status shows as a `ThemeIcon`. */
    private readonly extensionUri?: vscode.Uri,
    /** The agent's icon files (the chat tab icon), for the Model row (#98). */
    private readonly harnessIcon?: (harnessId: string) => Promise<vscode.IconPath | undefined>,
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
    const rootIds = this.rootSignature();
    if (this.rootDirty || rootIds !== this.lastRootIds) {
      this.changeEmitter.fire(undefined);
    } else {
      // One event per batch: rows no longer move while sessions run (#98), so busy sessions only update in place.
      const changed = [...this.dirtySessions]
        .filter((id) => this.store.getSession(id))
        .map((id) => this.sessionElement(id));
      if (changed.length) this.changeEmitter.fire(changed);
    }
    this.lastRootIds = rootIds;
    this.rootDirty = false;
    this.dirtySessions.clear();
  }

  /** Order, visibility and grouping of rows: a change needs a root refresh. */
  private rootSignature(): string {
    const sessions = this.visibleSessions();
    if (this.viewState.groupBy === 'none') return sessions.map((s) => s.id).join('\n');
    return this.groups(sessions)
      .map((g) => `${g.key}:${g.sessions.map((s) => s.id).join(',')}`)
      .join('\n');
  }

  setViewState(state: SessionsViewState): void {
    this.viewState = state;
    this.refresh();
  }

  get state(): SessionsViewState {
    return this.viewState;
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

  /** The manual order (#98). */
  setOrder(order: readonly string[]): void {
    this.order = order;
    this.refresh();
  }

  /** The agents' icons changed (the registry loaded): look them up again. */
  resetHarnessIcons(): void {
    this.harnessIcons.clear();
    this.refresh();
  }

  private element(key: string, make: () => SessionsElement): SessionsElement {
    let e = this.elements.get(key);
    if (!e) {
      e = make();
      this.elements.set(key, e);
    }
    return e;
  }

  groupElement(key: string): SessionsElement {
    return this.element(`g:${key}`, () => ({ type: 'group', key }));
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

  private quotaElement(sessionId: string, key: string): SessionsElement {
    return this.element(`q:${sessionId}:${key}`, () => ({ type: 'quota', sessionId, key }));
  }

  /** Top-level sessions after the archived toggle and the filter, in the manual order (#98). */
  visibleSessions(): SessionLive[] {
    const all = this.store
      .topLevel()
      .filter(
        (s) =>
          (this.showArchived || !s.record.archived) &&
          matchesFilter(this.store, s, this.viewState.filter),
      );
    return orderSessions(all, this.order);
  }

  private groupContext() {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({
      name: f.name,
      path: f.uri.fsPath,
    }));
    return {
      folderOf: (p: string) => containingFolder(folders, p),
      harnessName: (id: string) => this.harnessDisplayName(id) ?? id,
    };
  }

  private groups(sessions: SessionLive[]): SessionGroup[] {
    const groupBy = this.viewState.groupBy;
    if (groupBy === 'none') return [];
    return groupSessions(this.store, sessions, groupBy, this.groupContext());
  }

  /** The key of the group the session is shown in; undefined without grouping. */
  groupKeyOf(session: SessionLive): string | undefined {
    const groupBy = this.viewState.groupBy;
    if (groupBy === 'none') return undefined;
    return groupOf(this.store, session, groupBy, this.groupContext()).key;
  }

  private harness(session: SessionLive): string {
    return harnessName(session, this.harnessDisplayName(session.record.harnessId));
  }

  getChildren(element?: SessionsElement): SessionsElement[] {
    if (!element) {
      const sessions = this.visibleSessions();
      this.lastRootIds = this.rootSignature();
      if (this.viewState.groupBy === 'none') return sessions.map((s) => this.sessionElement(s.id));
      return this.groups(sessions).map((g) => this.groupElement(g.key));
    }
    if (element.type === 'group') {
      const group = this.groups(this.visibleSessions()).find((g) => g.key === element.key);
      return (group?.sessions ?? []).map((s) => this.sessionElement(s.id));
    }
    const session = this.store.getSession(element.sessionId);
    if (!session) return [];
    if (element.type === 'session') {
      return fieldRows(session, this.locale).map((r) => this.fieldElement(session.id, r.field));
    }
    if (element.type === 'field' && element.field === 'other') {
      return otherSettings(session).map((o) => this.optionElement(session.id, o.option.id));
    }
    if (element.type === 'field' && element.field === 'limits' && session.quota) {
      return quotaRows(session.quota, this.locale).map((r) => this.quotaElement(session.id, r.key));
    }
    return [];
  }

  getParent(element: SessionsElement): SessionsElement | undefined {
    if (element.type === 'group') return undefined;
    if (element.type === 'session') {
      const session = this.store.getSession(element.sessionId);
      const key = session ? this.groupKeyOf(session) : undefined;
      return key ? this.groupElement(key) : undefined;
    }
    if (element.type === 'field') return this.sessionElement(element.sessionId);
    if (element.type === 'quota') return this.fieldElement(element.sessionId, 'limits');
    return this.fieldElement(element.sessionId, 'other');
  }

  getTreeItem(element: SessionsElement): vscode.TreeItem {
    if (element.type === 'group') return this.groupItem(element.key);
    const session = this.store.getSession(element.sessionId);
    if (!session) return new vscode.TreeItem('(removed)');
    switch (element.type) {
      case 'session':
        return this.sessionItem(session);
      case 'field':
        return this.fieldItem(session, element.field);
      case 'otherOption':
        return this.optionItem(session, element.optionId);
      case 'quota':
        return this.quotaItem(session, element.key);
    }
  }

  private groupItem(key: string): vscode.TreeItem {
    const group = this.groups(this.visibleSessions()).find((g) => g.key === key);
    const item = new vscode.TreeItem(
      group?.label ?? '(empty)',
      vscode.TreeItemCollapsibleState.Expanded,
    );
    const count = group?.sessions.length ?? 0;
    item.id = `group:${key}`;
    item.description = String(count);
    item.tooltip = `${group?.label ?? ''}: ${count} session${count === 1 ? '' : 's'}`;
    item.contextValue =
      key.startsWith('custom:') && key !== 'custom:' ? 'sunbeam.group custom' : 'sunbeam.group';
    item.iconPath = new vscode.ThemeIcon(
      key.startsWith('harness:') ? 'hubot' : key.startsWith('state:') ? 'pulse' : 'folder',
    );
    return item;
  }

  private sessionItem(session: SessionLive): vscode.TreeItem {
    const title = sessionTitle(session);
    const harness = this.harness(session);
    const status = statusOf(this.store, session);
    const item = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `session:${session.id}`;
    item.description = sessionDescription(session, harness);
    item.iconPath = this.statusIcon(status);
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

  private statusIcon(status: StatusPresentation): vscode.IconPath {
    if (!this.extensionUri) {
      return new vscode.ThemeIcon(status.icon, new vscode.ThemeColor(status.color));
    }
    const files = statusIconFile(status);
    return {
      light: vscode.Uri.joinPath(this.extensionUri, files.light),
      dark: vscode.Uri.joinPath(this.extensionUri, files.dark),
    };
  }

  private fieldItem(session: SessionLive, field: FieldKind): vscode.TreeItem {
    const row = fieldRows(session, this.locale).find((r) => r.field === field);
    if (!row) return new vscode.TreeItem('(not available)');
    const item = new vscode.TreeItem(
      row.label,
      field === 'other' || field === 'limits'
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = `field:${session.id}:${field}`;
    if (row.description !== undefined) item.description = row.description;
    item.tooltip = row.tooltip;
    item.contextValue = row.contextValue;
    // Rows with an icon show only their value (#98): screen readers still hear the row's name.
    if (row.icon) {
      item.iconPath = this.fieldIcon(row.icon, session);
      item.accessibilityInformation = { label: `${row.name}: ${row.label}` };
    }
    if (field === 'cwd') {
      item.resourceUri = vscode.Uri.file(session.record.cwd);
    } else if (row.config) {
      item.command = {
        command: CHANGE_SETTING,
        title: 'Change',
        arguments: [session.id, row.config.option.id],
      };
    }
    return item;
  }

  private fieldIcon(icon: FieldIcon, session: SessionLive): vscode.IconPath {
    if (icon === 'folder') return vscode.ThemeIcon.Folder;
    if (icon === 'harness') return this.agentIcon(session.record.harnessId);
    return new vscode.ThemeIcon(icon);
  }

  /** The agent's icon (loaded once per harness; `hubot` until it is ready, or when there is none). */
  private agentIcon(harnessId: string): vscode.IconPath {
    const fallback = new vscode.ThemeIcon('hubot');
    const known = this.harnessIcons.get(harnessId);
    if (known !== undefined || !this.harnessIcon) return known ?? fallback;
    this.harnessIcons.set(harnessId, null);
    void this.harnessIcon(harnessId).then(
      (icon) => {
        if (!icon || this.harnessIcons.get(harnessId) !== null) return;
        this.harnessIcons.set(harnessId, icon);
        this.refresh();
      },
      () => undefined,
    );
    return fallback;
  }

  private optionItem(session: SessionLive, optionId: string): vscode.TreeItem {
    const view = otherSettings(session).find((o) => o.option.id === optionId);
    if (!view) return new vscode.TreeItem('(removed)');
    const item = new vscode.TreeItem(view.option.name, vscode.TreeItemCollapsibleState.None);
    item.id = `option:${session.id}:${optionId}`;
    item.description = view.currentLabel;
    item.tooltip = view.option.description ?? view.option.name;
    item.contextValue = 'sunbeam.field.otherOption';
    item.command = { command: CHANGE_SETTING, title: 'Change', arguments: [session.id, optionId] };
    return item;
  }

  private quotaItem(session: SessionLive, key: string): vscode.TreeItem {
    const row = session.quota && quotaRows(session.quota, this.locale).find((r) => r.key === key);
    if (!row) return new vscode.TreeItem('(no longer reported)');
    const item = new vscode.TreeItem(row.label, vscode.TreeItemCollapsibleState.None);
    item.id = `quota:${session.id}:${key}`;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.iconPath = new vscode.ThemeIcon(
      row.icon,
      row.color ? new vscode.ThemeColor(row.color) : undefined,
    );
    item.contextValue = 'sunbeam.field.quotaMeter';
    return item;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
