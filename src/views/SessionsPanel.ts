import * as vscode from 'vscode';
import { type ChatPanels } from '../chat/ChatPanels';
import { type HarnessRegistry, showLaunchError } from '../harness/HarnessRegistry';
import { getConfig, getOtherConfig, LEGACY_MODE_OPTION_ID, type ConfigView } from '../model/config';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { type SessionLive } from '../model/types';
import { errorMessage } from '../util/logger';
import { ClickRouter } from './ClickRouter';
import { type Prompter } from './Prompter';
import { type SelectionService } from './SelectionService';
import { configPickItems, sessionTitle } from './sessionPresentation';
import {
  CHANGE_SETTING,
  COPY_SESSION_ID,
  INTERNAL_CLICK,
  SessionsTreeProvider,
  type SessionsElement,
} from './SessionsTreeProvider';

const SESSIONS_VIEW_ID = 'soliscodeAiCoder.sessions';
const SHOW_ARCHIVED_KEY = 'soliscodeAiCoder.showArchived';

export interface SessionsPanelDeps {
  store: SessionStore;
  sessions: SessionService;
  registry: HarnessRegistry;
  chat: ChatPanels;
  selection: SelectionService;
  prompter: () => Prompter;
  log: vscode.LogOutputChannel;
}

/** A command argument: a tree element (menus), a session id (internal calls) or nothing (palette, keys). */
type SessionArg = SessionsElement | string | undefined;

/** The primary-side-bar Sessions Panel (phase 3): tree view, selection, click routing and commands. */
export class SessionsPanel implements vscode.Disposable {
  readonly provider: SessionsTreeProvider;
  readonly treeView: vscode.TreeView<SessionsElement>;
  private readonly clicks: ClickRouter;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(private readonly deps: SessionsPanelDeps) {
    const { store, registry, selection, chat } = deps;
    this.provider = new SessionsTreeProvider(
      store,
      (id) => registry.get(id)?.displayName,
      vscode.env.language,
    );
    this.treeView = vscode.window.createTreeView(SESSIONS_VIEW_ID, {
      treeDataProvider: this.provider,
      showCollapseAll: true,
    });
    this.clicks = new ClickRouter(() =>
      vscode.workspace.getConfiguration('soliscodeAiCoder').get<number>('doubleClickMs', 400),
    );
    this.disposables.push(
      this.provider,
      this.treeView,
      this.treeView.onDidChangeSelection((e) => {
        const element = e.selection[0];
        // The tree reports an empty selection late when the selected row disappears (a removed session),
        // possibly after another session was selected programmatically: keep a selection that still exists.
        const current = selection.sessionId;
        if (!element && current && this.deps.store.get(current)) return;
        selection.set(element?.sessionId);
        // Selecting a session reveals its chat tab if one exists; it never opens a new one.
        if (element?.type === 'session') chat.reveal(element.sessionId, true);
      }),
    );
    void vscode.commands.executeCommand('setContext', SHOW_ARCHIVED_KEY, false);
    this.registerCommands();
  }

  /**
   * Selects a session in the tree. The selection model is set first, so the Info Panel follows even if the
   * tree has not caught up yet (a session that was just created); the reveal is retried briefly and never
   * fails the caller.
   */
  async select(sessionId: string): Promise<void> {
    this.deps.store.flush();
    this.deps.selection.set(sessionId);
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await this.treeView.reveal(this.provider.sessionElement(sessionId), { select: true });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    this.deps.log.debug(`Could not reveal session ${sessionId} in the Sessions view`);
  }

  private sessionId(arg: SessionArg): string | undefined {
    if (typeof arg === 'string') return arg;
    if (arg) return arg.sessionId;
    return this.deps.selection.sessionId ?? this.treeView.selection[0]?.sessionId;
  }

  private session(arg: SessionArg): SessionLive | undefined {
    const id = this.sessionId(arg);
    const session = id ? this.deps.store.getSession(id) : undefined;
    if (!session) void vscode.window.showInformationMessage('Select a session first.');
    return session;
  }

  /** Runs a session action, reporting failures as a toast and in the log. */
  private async run(what: string, action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (err) {
      this.deps.log.error(`${what} failed: ${errorMessage(err)}`);
      void vscode.window.showErrorMessage(`${what} failed: ${errorMessage(err)}`);
    }
  }

  private registerCommands(): void {
    const { sessions, chat } = this.deps;
    const register = (id: string, fn: (...args: never[]) => unknown) =>
      this.disposables.push(vscode.commands.registerCommand(id, fn));

    register(INTERNAL_CLICK, (sessionId: string) => {
      if (this.clicks.click(sessionId)) chat.open(sessionId);
    });
    register('soliscodeAiCoder.openChat', (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) chat.open(session.id);
    });
    register(CHANGE_SETTING, (sessionId: string, optionId: string) =>
      this.changeSetting(sessionId, optionId),
    );
    register(COPY_SESSION_ID, async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      await vscode.env.clipboard.writeText(session.id);
      vscode.window.setStatusBarMessage('Copied', 2000);
    });
    register('soliscodeAiCoder.renameSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      const value = await this.deps.prompter().input({
        title: 'Rename session',
        value: session.record.titleOverride ?? sessionTitle(session),
        prompt: 'Leave empty to use the title from the agent.',
      });
      if (value !== undefined) sessions.rename(session.id, value);
    });
    for (const [id, pinned] of [
      ['soliscodeAiCoder.pinSession', true],
      ['soliscodeAiCoder.unpinSession', false],
    ] as const) {
      register(id, (arg: SessionArg) => {
        const session = this.session(arg);
        if (session) sessions.setPinned(session.id, pinned);
      });
    }
    for (const [id, archived] of [
      ['soliscodeAiCoder.archiveSession', true],
      ['soliscodeAiCoder.unarchiveSession', false],
    ] as const) {
      register(id, (arg: SessionArg) => {
        const session = this.session(arg);
        if (session) sessions.setArchived(session.id, archived);
      });
    }
    register('soliscodeAiCoder.cancelTurn', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) await this.run('Cancel', () => sessions.cancel(session.id));
    });
    register('soliscodeAiCoder.closeSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      const active = session.state === 'running' || session.state === 'requires_action';
      if (
        active &&
        !(await this.deps
          .prompter()
          .confirm(
            `Close "${sessionTitle(session)}"?`,
            'The agent is still working. Closing stops the turn and the agent process.',
            'Close Session',
          ))
      ) {
        return;
      }
      await this.run('Close session', () => sessions.close(session.id));
    });
    register('soliscodeAiCoder.deleteSession', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      const confirmed = await this.deps
        .prompter()
        .confirm(
          `Delete "${sessionTitle(session)}"?`,
          'The agent deletes this session from its history. This cannot be undone.',
          'Delete Session',
        );
      if (confirmed) await this.run('Delete session', () => sessions.delete(session.id));
    });
    register('soliscodeAiCoder.revealWorkingDirectory', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) {
        await vscode.commands.executeCommand(
          'revealInExplorer',
          vscode.Uri.file(session.record.cwd),
        );
      }
    });
    register('soliscodeAiCoder.openWorkingDirectoryInNewWindow', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session) {
        await vscode.commands.executeCommand(
          'vscode.openFolder',
          vscode.Uri.file(session.record.cwd),
          { forceNewWindow: true },
        );
      }
    });
    register('soliscodeAiCoder.copyWorkingDirectory', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (!session) return;
      await vscode.env.clipboard.writeText(session.record.cwd);
      vscode.window.setStatusBarMessage('Copied', 2000);
    });
    register('soliscodeAiCoder.openSessionProtocolLog', async (arg: SessionArg) => {
      const session = this.session(arg);
      if (session)
        await vscode.commands.executeCommand('soliscodeAiCoder.showProtocolLog', session.id);
    });
    register('soliscodeAiCoder.newSession', () => this.newSession());
    register('soliscodeAiCoder.refreshSessions', () => {
      this.provider.refresh();
    });
    for (const [id, show] of [
      ['soliscodeAiCoder.showArchived', true],
      ['soliscodeAiCoder.hideArchived', false],
    ] as const) {
      register(id, async () => {
        this.provider.setShowArchived(show);
        await vscode.commands.executeCommand('setContext', SHOW_ARCHIVED_KEY, show);
      });
    }
  }

  /** The config option behind a row: a category option, a legacy mode, or an `other` option. */
  private configView(session: SessionLive, optionId: string): ConfigView | undefined {
    if (optionId === LEGACY_MODE_OPTION_ID) return getConfig(session, 'mode');
    const categories = ['mode', 'model', 'model_config', 'speed', 'thought_level'] as const;
    for (const c of categories) {
      const view = getConfig(session, c);
      if (view?.option.id === optionId) return view;
    }
    return getOtherConfig(session).find((o) => o.option.id === optionId);
  }

  private async changeSetting(sessionId: string, optionId: string): Promise<void> {
    const session = this.deps.store.getSession(sessionId);
    const view = session ? this.configView(session, optionId) : undefined;
    if (!session || !view) return;
    if (!session.connected) {
      void vscode.window.showInformationMessage('The session is not connected.');
      return;
    }
    if (view.option.type !== 'select' && view.option.type !== 'boolean') {
      void vscode.window.showInformationMessage(
        `"${view.option.name}" cannot be changed here (unsupported option type).`,
      );
      return;
    }
    const picked = await this.deps.prompter().pick(configPickItems(view), {
      title: `${view.option.name} — ${sessionTitle(session)}`,
      placeholder: `Current: ${view.currentLabel}`,
    });
    if (!picked || picked.separator || picked.value === undefined || picked.picked) return;
    const value = picked.value;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Setting ${view.option.name}…` },
      () =>
        this.run(`Changing ${view.option.name}`, () =>
          this.deps.sessions.setConfig(sessionId, optionId, value),
        ),
    );
  }

  private async newSession(): Promise<void> {
    const { registry, sessions } = this.deps;
    const harness = await this.deps.prompter().pick(
      registry.getAll().map((h) => ({
        label: h.displayName,
        description: h.launchError ? `${h.id} — ${h.launchError}` : h.id,
        value: h.id,
      })),
      { title: 'New Session — pick a harness' },
    );
    if (typeof harness?.value !== 'string') return;
    const cwd = await this.pickFolder();
    if (!cwd) return;
    const harnessId = harness.value;
    try {
      const session = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Starting ${harness.label}…` },
        () => sessions.startSession(harnessId, cwd),
      );
      await this.select(session.id);
    } catch (err) {
      this.deps.log.error(`Starting ${harness.label} failed: ${errorMessage(err)}`);
      // Launch problems offer "Configure command…" (opens the harness setting).
      await showLaunchError(err);
    }
  }

  private async pickFolder(): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 1) return folders[0]?.uri.fsPath;
    if (folders.length > 1) {
      const picked = await this.deps.prompter().pick(
        folders.map((f) => ({ label: f.name, description: f.uri.fsPath, value: f.uri.fsPath })),
        { title: 'New Session — working directory' },
      );
      return typeof picked?.value === 'string' ? picked.value : undefined;
    }
    const uris = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      openLabel: 'Use as working directory',
    });
    return uris?.[0]?.fsPath;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
