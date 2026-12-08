import path from 'node:path';
import * as vscode from 'vscode';
import { type SessionStore } from '../model/SessionStore';

const PLAN_SCHEME = 'soliscode-plan';

/** Opens things the panels and the chat link to (overview §4 `links/`). */
export interface LinkService {
  /** Markdown plan: its `path` if given, else the content as a read-only `soliscode-plan:` document. */
  openPlan(nodeId: string, planId: string): Promise<void>;
  /** Modified file → diff against the merge-base (phase 5). */
  openFileDiff(nodeId: string, filePath: string): Promise<void>;
  /** Branch → GitLens Commit Graph or the built-in Source Control Graph (phase 5). */
  openBranchGraph(nodeId: string): Promise<void>;
}

function planUri(nodeId: string, planId: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: PLAN_SCHEME,
    path: `/${encodeURIComponent(nodeId)}/${encodeURIComponent(planId)}.md`,
  });
}

/** Serves markdown plans as read-only documents and refreshes them when the plan changes. */
class PlanDocuments implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly store: SessionStore) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    const [, nodeId = '', file = ''] = uri.path.split('/');
    const plan = this.store
      .get(decodeURIComponent(nodeId))
      ?.plans.get(decodeURIComponent(file.replace(/\.md$/, '')));
    if (plan?.type !== 'markdown' || !('content' in plan))
      return '_This plan is no longer available._';
    return plan.content;
  }

  refresh(nodeId: string): void {
    for (const doc of vscode.workspace.textDocuments) {
      if (
        doc.uri.scheme === PLAN_SCHEME &&
        doc.uri.path.startsWith(`/${encodeURIComponent(nodeId)}/`)
      ) {
        this.emitter.fire(doc.uri);
      }
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/**
 * Phase-4 `LinkService`: plans open for real; file and branch links are placeholders until phase 5
 * (the file opens without a diff).
 */
export class DefaultLinkService implements LinkService, vscode.Disposable {
  private readonly plans: PlanDocuments;
  private readonly disposables: { dispose(): void }[] = [];

  constructor(
    private readonly store: SessionStore,
    private readonly log: { info(message: string): void },
  ) {
    this.plans = new PlanDocuments(store);
    this.disposables.push(
      this.plans,
      vscode.workspace.registerTextDocumentContentProvider(PLAN_SCHEME, this.plans),
      store.onDidChangeSession((c) => {
        if (c.keys.includes('plans')) this.plans.refresh(c.sessionId);
      }),
    );
  }

  async openPlan(nodeId: string, planId: string): Promise<void> {
    const plan = this.store.get(nodeId)?.plans.get(planId);
    if (plan?.type !== 'markdown' || !('content' in plan)) return;
    if (plan.path) {
      const cwd = this.store.effectiveRoots(nodeId)?.cwd ?? '';
      const file = path.isAbsolute(plan.path) ? plan.path : path.resolve(cwd, plan.path);
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
      return;
    }
    const doc = await vscode.workspace.openTextDocument(planUri(nodeId, planId));
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  async openFileDiff(_nodeId: string, filePath: string): Promise<void> {
    this.log.info(
      `openFileDiff(${filePath}): diff vs merge-base arrives in phase 5; opening the file`,
    );
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(filePath));
  }

  async openBranchGraph(nodeId: string): Promise<void> {
    this.log.info(`openBranchGraph(${nodeId}): arrives in phase 5`);
    await vscode.window.showInformationMessage('Opening the branch graph arrives in phase 5.');
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
