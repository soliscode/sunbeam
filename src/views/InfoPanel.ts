import * as vscode from 'vscode';
import { type ChatPanels } from '../chat/ChatPanels';
import { type GitService } from '../git/GitService';
import { type LinkService } from '../links/LinkService';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { errorMessage } from '../util/logger';
import { DeferredClicks } from './ClickRouter';
import { InfoFileDecorations } from './FileDecorations';
import { breadcrumb } from './infoPresentation';
import {
  INFO_CLICK,
  INFO_OPEN_BRANCH,
  INFO_OPEN_FILE,
  INFO_OPEN_PLAN,
  InfoTreeProvider,
  type InfoElement,
} from './InfoTreeProvider';
import { type SelectionService } from './SelectionService';
import { sessionTitle } from './sessionPresentation';

const INFO_VIEW_ID = 'soliscodeAiCoder.info';
const DRILLED_KEY = 'soliscodeAiCoder.info.drilled';
const BRANCH_CHANGES_KEY = 'soliscodeAiCoder.info.branchChanges';

export interface InfoPanelDeps {
  store: SessionStore;
  sessions: SessionService;
  selection: SelectionService;
  chat: ChatPanels;
  git: GitService;
  links: LinkService;
  log: vscode.LogOutputChannel;
}

/** A subagent command argument: the tree element (menus) or a session id. */
type NodeArg = InfoElement | string | undefined;

/**
 * The Session Info Panel (phase 4) in the secondary side bar: shows the selected session or the subagent
 * drilled into, with Back navigation. Single click on a worktree subagent drills in; double click opens its
 * chat (the drill-in waits out the double-click window, because it re-roots the tree).
 */
export class InfoPanel implements vscode.Disposable {
  readonly provider: InfoTreeProvider;
  readonly treeView: vscode.TreeView<InfoElement>;
  /** Git status letters on Modified Files rows. */
  readonly decorations = new InfoFileDecorations();
  private readonly clicks: DeferredClicks;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(private readonly deps: InfoPanelDeps) {
    const { store, selection, git } = deps;
    const decorations = this.decorations;
    this.disposables.push(decorations);
    this.provider = new InfoTreeProvider(
      store,
      selection,
      git,
      decorations,
      () =>
        vscode.workspace
          .getConfiguration('soliscodeAiCoder')
          .get<string>('modifiedFiles.defaultView', 'agent') === 'branch',
      (message) => {
        deps.log.warn(message);
      },
    );
    this.treeView = vscode.window.createTreeView(INFO_VIEW_ID, { treeDataProvider: this.provider });
    this.clicks = new DeferredClicks(() =>
      vscode.workspace.getConfiguration('soliscodeAiCoder').get<number>('doubleClickMs', 400),
    );
    this.disposables.push(
      this.provider,
      this.treeView,
      this.clicks,
      selection.onDidChange(() => {
        this.updateTitle();
        void vscode.commands.executeCommand(
          'setContext',
          BRANCH_CHANGES_KEY,
          this.provider.showsBranchChanges,
        );
      }),
      store.onDidChangeTree(() => {
        this.prune();
        this.updateTitle();
      }),
    );
    void vscode.commands.executeCommand('setContext', DRILLED_KEY, false);
    void vscode.commands.executeCommand('setContext', BRANCH_CHANGES_KEY, false);
    this.registerCommands();
  }

  private title(id: string): string {
    const node = this.deps.store.get(id);
    if (!node) return id;
    return node.kind === 'session' ? sessionTitle(node) : (node.title ?? id.slice(0, 8));
  }

  /** Breadcrumb in the view description while drilled in; context key for the Back actions. */
  private updateTitle(): void {
    const { selection, store } = this.deps;
    this.treeView.description = selection.drilled
      ? breadcrumb(store, selection.path, (id) => this.title(id))
      : '';
    void vscode.commands.executeCommand('setContext', DRILLED_KEY, selection.drilled);
  }

  /**
   * Keeps the drill stack valid: a removed subagent pops to its nearest existing ancestor; a closed or
   * disconnected session pops back to the session itself.
   */
  private prune(): void {
    const { selection, store } = this.deps;
    const root = selection.sessionId ? store.getSession(selection.sessionId) : undefined;
    if (selection.sessionId && !root) {
      selection.set(undefined);
      return;
    }
    selection.prune((id) => store.get(id) !== undefined, root?.connected === false ? 1 : undefined);
  }

  private drillIn(childId: string): void {
    const { store, selection, chat } = this.deps;
    const child = store.get(childId);
    if (child?.kind !== 'subagent') return;
    // Drilling may skip levels (a worktree grandchild shown in the nested tree): push the whole path.
    const chain: string[] = [];
    for (let n: string | undefined = childId; n && n !== selection.focusedId;) {
      chain.unshift(n);
      const node = store.get(n);
      n = node?.kind === 'subagent' ? node.parentId : undefined;
    }
    for (const id of chain) selection.drill(id);
    // Mirror the Sessions Panel: reveal the subagent's chat tab if it exists, never create one.
    chat.reveal(childId, true);
  }

  private nodeId(arg: NodeArg): string | undefined {
    if (typeof arg === 'string') return arg;
    if (arg?.type === 'subagent') return arg.sessionId;
    return undefined;
  }

  private registerCommands(): void {
    const { store, sessions, selection, chat, links, log } = this.deps;
    const register = (id: string, fn: (...args: never[]) => unknown) =>
      this.disposables.push(vscode.commands.registerCommand(id, fn));

    register(INFO_CLICK, (childId: string) => {
      const child = store.get(childId);
      const worktree = child?.kind === 'subagent' && child.isWorktree;
      this.clicks.click(
        childId,
        () => {
          if (worktree) this.drillIn(childId);
        },
        () => {
          chat.open(childId);
        },
      );
    });
    register('soliscodeAiCoder.info.drillIn', (arg: NodeArg) => {
      const id = this.nodeId(arg);
      if (id) this.drillIn(id);
    });
    register('soliscodeAiCoder.info.back', () => selection.back());
    register('soliscodeAiCoder.info.backToSession', () => {
      selection.backToRoot();
    });
    register('soliscodeAiCoder.info.openChat', (arg: NodeArg) => {
      const id = this.nodeId(arg);
      if (id) chat.open(id);
    });
    register('soliscodeAiCoder.info.cancelSubagent', async (arg: NodeArg) => {
      const id = this.nodeId(arg);
      if (!id) return;
      try {
        await sessions.cancel(id);
      } catch (err) {
        log.error(`Cancel ${id} failed: ${errorMessage(err)}`);
        void vscode.window.showErrorMessage(`Cancel failed: ${errorMessage(err)}`);
      }
    });
    register('soliscodeAiCoder.info.copySessionId', async (arg: NodeArg) => {
      const id = this.nodeId(arg);
      if (!id) return;
      await vscode.env.clipboard.writeText(id);
      vscode.window.setStatusBarMessage('Copied', 2000);
    });
    register(INFO_OPEN_PLAN, (nodeId: string, planId: string) => links.openPlan(nodeId, planId));
    register(INFO_OPEN_FILE, (nodeId: string, filePath: string) =>
      links.openFileDiff(nodeId, filePath),
    );
    register(INFO_OPEN_BRANCH, (nodeId: string) => links.openBranchGraph(nodeId));

    // Branch row menu.
    const branchNode = (arg: InfoElement | string | undefined) =>
      typeof arg === 'string' ? arg : arg?.nodeId;
    const branchCommands: [string, (nodeId: string) => Promise<void>][] = [
      ['soliscodeAiCoder.info.openAllChanges', (id) => links.openAllChanges(id)],
      ['soliscodeAiCoder.info.openInBuiltInGraph', (id) => links.openInBuiltInGraph(id)],
      ['soliscodeAiCoder.info.copyBranchName', (id) => links.copyBranchName(id)],
    ];
    for (const [id, run] of branchCommands) {
      register(id, async (arg: InfoElement | string | undefined) => {
        const nodeId = branchNode(arg);
        if (nodeId) await run(nodeId);
      });
    }

    // File row menu (and the inline Open File action).
    const fileCommands: [string, (nodeId: string, file: string) => Promise<void>][] = [
      ['soliscodeAiCoder.info.openFileOnly', (_n, f) => links.openFile(f)],
      ['soliscodeAiCoder.info.openChangesVsHead', (_n, f) => links.openChangesVsHead(f)],
      ['soliscodeAiCoder.info.revealFileInExplorer', (_n, f) => links.revealInExplorer(f)],
      ['soliscodeAiCoder.info.revealFileInScm', (_n, f) => links.revealInScm(f)],
      ['soliscodeAiCoder.info.copyFilePath', (_n, f) => links.copyPath(f)],
      ['soliscodeAiCoder.info.copyRelativeFilePath', (n, f) => links.copyRelativePath(n, f)],
    ];
    for (const [id, run] of fileCommands) {
      register(id, async (arg: InfoElement | undefined) => {
        if (arg?.type === 'file') await run(arg.nodeId, arg.path);
      });
    }
    for (const [id, show] of [
      ['soliscodeAiCoder.info.showBranchChanges', true],
      ['soliscodeAiCoder.info.showAgentChanges', false],
    ] as const) {
      register(id, async () => {
        this.provider.setBranchChanges(show);
        await vscode.commands.executeCommand('setContext', BRANCH_CHANGES_KEY, show);
      });
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
