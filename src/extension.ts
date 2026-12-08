import * as vscode from 'vscode';
import { quickPickAuthHandler } from './acp/authentication';
import { ConnectionManager } from './acp/ConnectionManager';
import { QuickPickInteractionBroker } from './acp/QuickPickInteractionBroker';
import { VscodeFileAccess } from './acp/VscodeFileAccess';
import { registerDevCommands } from './devCommands';
import { HarnessRegistry } from './harness/HarnessRegistry';
import { RecordPersistence, TranscriptCache } from './model/persistence';
import { SessionService } from './model/SessionService';
import { SessionStore } from './model/SessionStore';
import { TrackingBroker } from './model/TrackingBroker';
import { type InteractionBroker } from './acp/InteractionBroker';
import { ChatPanelManager } from './chat/ChatPanels';
import { registerChatCommands } from './chat/chatCommands';
import { VscodePrompter, type Prompter } from './views/Prompter';
import { SelectionService } from './views/SelectionService';
import { SessionsPanel } from './views/SessionsPanel';
import { InfoPanel } from './views/InfoPanel';
import { VscodeGitService, type GitService } from './git/GitService';
import { DefaultLinkService, type LinkService } from './links/LinkService';
import { WorktreeService } from './git/WorktreeService';
import { AttentionService } from './attention/AttentionService';

/** Returned from `activate` so integration tests can drive the extension without UI. */
export interface SolisCodeApi {
  registry: HarnessRegistry;
  connections: ConnectionManager;
  store: SessionStore;
  sessions: SessionService;
  /** Replaces the user-facing broker; pending requests are still tracked in the store. */
  setInteractionBroker(broker: InteractionBroker | undefined): void;
  sessionsPanel: SessionsPanel;
  git: GitService;
  links: LinkService;
  infoPanel: InfoPanel;
  selection: SelectionService;
  chat: ChatPanelManager;
  /** Replaces the QuickPick/InputBox/confirm prompts used by panel commands (tests). */
  setPrompter(prompter: Prompter): void;
  worktrees: WorktreeService;
  attention: AttentionService;
  /** Where session records and the Sessions view state persist (tests check what survives a reload). */
  workspaceState: vscode.Memento;
  log: vscode.LogOutputChannel;
}

let manager: ConnectionManager | undefined;
let sessions: SessionService | undefined;

export function activate(context: vscode.ExtensionContext): SolisCodeApi {
  const log = vscode.window.createOutputChannel('SolisCode AI Coder', { log: true });
  context.subscriptions.push(log);
  const version = (context.extension.packageJSON as { version?: string }).version ?? '0.0.0';
  log.info(`SolisCode AI Coder ${version} activated (${vscode.env.appName} ${vscode.version})`);

  const registry = new HarnessRegistry(context.globalStorageUri.fsPath, log);
  context.subscriptions.push(registry);
  void registry.refresh();

  // The store asks git whether a subagent's cwd is a worktree root, and git needs the store: the probe
  // closure refers to `gitService`, which exists before the store can call it.
  const store: SessionStore = new SessionStore({
    logger: log,
    worktreeProbe: {
      isWorktreeRoot: (dir: string): Promise<boolean> => gitService.isWorktreeRoot(dir),
    },
  });
  const gitService: VscodeGitService = new VscodeGitService(store, log);
  context.subscriptions.push(gitService);
  context.subscriptions.push({
    dispose: () => {
      store.dispose();
    },
  });
  const records = new RecordPersistence(context.workspaceState);
  const transcripts = new TranscriptCache(
    vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'transcripts').fsPath,
    log,
  );
  // Requests wait for the chat cards; QuickPicks serve session-less requests and the fallback command.
  const broker = new TrackingBroker(
    store,
    new QuickPickInteractionBroker((sessionId) => {
      const node = store.get(sessionId);
      return node?.title ?? sessionId.slice(0, 8);
    }),
  );

  manager = new ConnectionManager({
    registry,
    logger: log,
    files: new VscodeFileAccess(),
    broker,
    authHandler: quickPickAuthHandler,
    clientInfo: { name: 'soliscode-ai-coder', title: 'SolisCode AI Coder', version },
  });
  sessions = new SessionService({
    store,
    connections: manager,
    records,
    transcripts,
    baseRefs: gitService,
    logger: log,
  });
  // Persisted sessions appear disconnected (`unknown`) until reconnect (phase 8).
  for (const record of records.load()) store.addSession(record, { connected: false });

  const selection = new SelectionService();
  const links = new DefaultLinkService(store, gitService, log);
  // The chat's "Show in Session Info" needs the Sessions panel, which needs the chat: bound late.
  let focusInfo: (id: string) => void = () => undefined;
  const chat = new ChatPanelManager({
    store,
    sessions,
    broker,
    links,
    log,
    extensionUri: context.extensionUri,
    harnessDisplayName: (id) => registry.get(id)?.displayName,
    focusInfo: (id) => {
      focusInfo(id);
    },
    showProtocolLog: (id) => {
      void manager?.showProtocolLog(id);
    },
    testMode: context.extensionMode === vscode.ExtensionMode.Test,
  });
  let prompter: Prompter = new VscodePrompter();
  const worktrees = new WorktreeService(gitService, log);
  const sessionsPanel = new SessionsPanel({
    store,
    sessions,
    registry,
    chat,
    selection,
    prompter: () => prompter,
    log,
    worktrees,
    workspaceState: context.workspaceState,
    globalState: context.globalState,
  });
  const attention = new AttentionService({
    store,
    view: sessionsPanel.treeView,
    chats: chat,
    log,
    focusSessionsView: () => vscode.commands.executeCommand('soliscodeAiCoder.sessions.focus'),
  });
  const infoPanel = new InfoPanel({
    store,
    sessions,
    selection,
    chat,
    git: gitService,
    links,
    log,
  });
  focusInfo = (id) => {
    const root = store.rootOf(id);
    if (!root) return;
    void sessionsPanel.select(root.id).then(async () => {
      if (id !== root.id) selection.drill(id);
      await vscode.commands.executeCommand('workbench.view.extension.soliscodeAiCoderInfo');
    });
  };
  context.subscriptions.push(
    sessionsPanel,
    attention,
    infoPanel,
    links,
    chat,
    selection,
    registerChatCommands({ store, broker, chat, selectedSession: () => selection.sessionId }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('soliscodeAiCoder.showHarnesses', async () => {
      const status = registry.registryStatus;
      const items = registry.getAll().map((h) => ({
        label: `$(${h.icon && !h.icon.includes('/') ? h.icon : 'hubot'}) ${h.displayName}`,
        description: `${h.id} · ${h.source}${h.registry?.version ? ` · v${h.registry.version}` : ''}`,
        detail: registry.describe(h),
      }));
      await vscode.window.showQuickPick(items, {
        title: 'Harnesses',
        placeHolder: status?.error
          ? `${status.error}${status.doc ? ' — showing cached registry' : ''}`
          : status?.fetchedAt
            ? `ACP Registry as of ${new Date(status.fetchedAt).toLocaleString()}`
            : 'ACP Registry not loaded yet',
        matchOnDescription: true,
        matchOnDetail: true,
      });
    }),
    vscode.commands.registerCommand('soliscodeAiCoder.showProtocolLog', (sessionId?: unknown) =>
      manager?.showProtocolLog(typeof sessionId === 'string' ? sessionId : undefined),
    ),
    vscode.commands.registerCommand('soliscodeAiCoder.refreshRegistry', async () => {
      const result = await registry.refresh(true);
      if (result.error) void vscode.window.showWarningMessage(result.error);
      else
        void vscode.window.showInformationMessage(
          `ACP Registry refreshed (${result.doc?.agents.length} agents).`,
        );
    }),
  );

  const devMode = context.extensionMode !== vscode.ExtensionMode.Production;
  void vscode.commands.executeCommand('setContext', 'soliscodeAiCoder.dev', devMode);
  registerDevCommands(context, sessions, () => selection.sessionId, log);

  return {
    registry,
    connections: manager,
    store,
    sessions,
    setInteractionBroker: (b) => {
      broker.setInner(b);
    },
    sessionsPanel,
    infoPanel,
    git: gitService,
    links,
    selection,
    chat,
    setPrompter: (p) => {
      prompter = p;
    },
    worktrees,
    attention,
    workspaceState: context.workspaceState,
    log,
  };
}

export async function deactivate(): Promise<void> {
  await manager?.dispose();
  await sessions?.dispose();
  manager = undefined;
  sessions = undefined;
}
