import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { type ChangedFile, type GitService } from '../git/GitService';
import { findPlan, isProposedPlanId } from '../model/plans';
import { type SessionStore } from '../model/SessionStore';
import { type Plan, type SessionNode } from '../model/types';
import {
  fileRows,
  planEntryDescription,
  planDocLabel,
  planEntryIcon,
  planLabel,
  planProgress,
  showNoPlan,
  subagentRow,
  shownPlan,
  visiblePlans,
} from './infoPresentation';
import { infoFileUri, type InfoFileDecorations } from './FileDecorations';
import { type SelectionService } from './SelectionService';

export type InfoSection = 'branch' | 'plan' | 'files' | 'subagents';

export type InfoElement =
  | { type: 'section'; nodeId: string; section: InfoSection }
  | { type: 'branch'; nodeId: string }
  | { type: 'plan'; nodeId: string; planId: string }
  | { type: 'planEntry'; nodeId: string; planId: string; index: number }
  | { type: 'planDoc'; nodeId: string; planId: string }
  | { type: 'noPlan'; nodeId: string }
  | { type: 'file'; nodeId: string; path: string; status?: string | undefined; branchView: boolean }
  | { type: 'branchChangesUnavailable'; nodeId: string }
  /** A problem with the node's working directory (missing folder, removed worktree), shown above the sections. */
  | { type: 'warning'; nodeId: string; message: string }
  /** `sessionId` is the subagent's own id (so shared commands can take the element). */
  | { type: 'subagent'; nodeId: string; sessionId: string };

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export const INFO_CLICK = 'soliscodeAiCoder.info.click';
export const INFO_OPEN_PLAN = 'soliscodeAiCoder.info.openPlan';
export const INFO_OPEN_FILE = 'soliscodeAiCoder.info.openFile';
export const INFO_OPEN_BRANCH = 'soliscodeAiCoder.info.openBranchGraph';

const SECTION_LABELS: Record<InfoSection, string> = {
  branch: 'Branch',
  plan: 'Plan',
  files: 'Modified Files',
  subagents: 'Subagents',
};

/**
 * The Session Info Panel tree (overview §6.2) for the focused node: the selected session, or the subagent
 * drilled into. Ids are `<nodeId>/<section>/<key>` so expansion survives refreshes.
 */
export class InfoTreeProvider implements vscode.TreeDataProvider<InfoElement>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<InfoElement | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly disposables: { dispose(): void }[] = [this.emitter];
  /** Agent ⇄ all-branch-changes view, remembered per top-level session. */
  private readonly branchView = new Map<string, boolean>();

  constructor(
    private readonly store: SessionStore,
    private readonly selection: SelectionService,
    private readonly git: GitService,
    private readonly decorations: InfoFileDecorations,
    /** `soliscodeAiCoder.modifiedFiles.defaultView === 'branch'`. */
    private readonly branchViewByDefault: () => boolean,
    private readonly log?: ((message: string) => void) | undefined,
  ) {
    this.disposables.push(
      selection.onDidChange(() => {
        this.refresh();
      }),
      // Only changes to the focused node or its descendants matter (events are already debounced).
      store.onDidChangeSession((c) => {
        const focused = this.selection.focusedId;
        if (focused && this.store.subtree(focused).includes(c.sessionId)) this.refresh();
      }),
    );
  }

  /** Whether the selected session's Modified Files show all branch changes (else agent changes). */
  get showsBranchChanges(): boolean {
    const root = this.selection.sessionId;
    return (root ? this.branchView.get(root) : undefined) ?? this.branchViewByDefault();
  }

  setBranchChanges(show: boolean): void {
    const root = this.selection.sessionId;
    if (root) this.branchView.set(root, show);
    this.refresh();
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  private node(id: string): SessionNode | undefined {
    return this.store.get(id);
  }

  async getChildren(element?: InfoElement): Promise<InfoElement[]> {
    if (!element) return this.sections();
    const node = this.node(element.nodeId);
    if (!node) return [];
    const nodeId = node.id;
    switch (element.type) {
      case 'section':
        switch (element.section) {
          case 'branch':
            return [{ type: 'branch', nodeId }];
          case 'plan': {
            const plans = visiblePlans(node);
            if (!plans.length) return showNoPlan(node) ? [{ type: 'noPlan', nodeId }] : [];
            const only = plans.length === 1 ? plans[0] : undefined;
            return only
              ? this.planChildren(nodeId, only)
              : plans.map((p) => ({ type: 'plan', nodeId, planId: p.planId }));
          }
          case 'files':
            return this.files(node);
          case 'subagents':
            return this.subagents(nodeId);
        }
        return [];
      case 'plan': {
        const plan = shownPlan(node, element.planId) ?? findPlan(node, element.planId);
        return plan ? this.planChildren(nodeId, plan) : [];
      }
      case 'subagent':
        return this.subagents(element.sessionId);
      case 'branch':
      case 'planEntry':
      case 'planDoc':
      case 'noPlan':
      case 'file':
      case 'branchChangesUnavailable':
      case 'warning':
        return [];
    }
  }

  /** Git lookups never throw into the tree: a failure (repository deleted, git gone) hides the git parts. */
  private async safely<T>(what: string, op: () => Promise<T>): Promise<T | undefined> {
    try {
      return await op();
    } catch (err) {
      this.log?.(
        `Session Info: ${what} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  private async sections(): Promise<InfoElement[]> {
    const focused = this.selection.focusedId;
    const node = focused ? this.node(focused) : undefined;
    if (!node) return [];
    const nodeId = node.id;
    const sections: InfoElement[] = [];
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const cwdExists = cwd ? await isDirectory(cwd) : false;
    if (cwd && !cwdExists) {
      sections.push({
        type: 'warning',
        nodeId,
        message: `Working directory not found: ${cwd}`,
      });
    } else if (await this.safely('branch', () => this.git.branchInfo(nodeId)))
      sections.push({ type: 'section', nodeId, section: 'branch' });
    if (visiblePlans(node).length || showNoPlan(node)) {
      sections.push({ type: 'section', nodeId, section: 'plan' });
    }
    // Subagents right after the plan, before Modified Files (#52).
    if (node.children.length) sections.push({ type: 'section', nodeId, section: 'subagents' });
    sections.push({ type: 'section', nodeId, section: 'files' });
    return sections;
  }

  /**
   * Agent view: files the agent changed in this session run, with the letter Source Control shows (none when
   * the file is clean there; the tool-call kind only outside git, #41).
   * Branch view: every change vs the merge-base plus untracked files.
   */
  private async files(node: SessionNode): Promise<InfoElement[]> {
    const nodeId = node.id;
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const exists = cwd !== undefined && (await isDirectory(cwd));
    const branchView = this.showsBranchChanges;
    let rows: InfoElement[];
    if (branchView) {
      const changes: ChangedFile[] | undefined = exists
        ? await this.safely('branch changes', () => this.git.branchChanges(nodeId))
        : undefined;
      if (!changes) {
        this.decorations.set(nodeId, []);
        return [{ type: 'branchChangesUnavailable', nodeId }];
      }
      rows = changes.map((c) => ({
        type: 'file',
        nodeId,
        path: c.path,
        status: c.status,
        branchView,
      }));
    } else {
      const changes: ChangedFile[] | undefined = exists
        ? await this.safely('Source Control changes', () => this.git.workingChanges(nodeId))
        : undefined;
      const status = new Map((changes ?? []).map((c) => [c.path, c.status]));
      rows = fileRows(node, cwd).map((r) => {
        const kind = node.modifiedFiles.get(r.path)?.kind;
        const outsideGit = kind === 'added' ? 'A' : kind === 'deleted' ? 'D' : 'M';
        return {
          type: 'file',
          nodeId,
          path: r.path,
          status: changes ? status.get(r.path) : outsideGit,
          branchView,
        };
      });
    }
    this.decorations.set(
      nodeId,
      rows.flatMap((r) =>
        r.type === 'file' && r.status ? [[r.path, r.status] as [string, string]] : [],
      ),
    );
    return rows;
  }

  /** A checklist: one row per ACP plan entry, with its live status. A Markdown plan: its document row. */
  private planChildren(nodeId: string, plan: Plan): InfoElement[] {
    if (plan.type === 'items' && 'entries' in plan) {
      return plan.entries.map((_, index) => ({
        type: 'planEntry',
        nodeId,
        planId: plan.planId,
        index,
      }));
    }
    return [{ type: 'planDoc', nodeId, planId: plan.planId }];
  }

  private subagents(parentId: string): InfoElement[] {
    return this.store
      .children(parentId)
      .map((c) => ({ type: 'subagent', nodeId: parentId, sessionId: c.id }));
  }

  getParent(): undefined {
    return undefined;
  }

  async getTreeItem(element: InfoElement): Promise<vscode.TreeItem> {
    const node = this.node(element.nodeId);
    if (!node) return new vscode.TreeItem('(removed)');
    const base = element.nodeId;
    switch (element.type) {
      case 'section':
        return this.sectionItem(node, element.section);
      case 'branch': {
        const info = await this.safely('branch', () => this.git.branchInfo(node.id));
        const item = new vscode.TreeItem(info?.branch ?? info?.detachedSha ?? '—');
        item.iconPath = new vscode.ThemeIcon('git-branch');
        item.id = `${base}/branch/row`;
        item.description = info?.baseRef
          ? `base: ${info.baseRef}`
          : info?.detachedSha
            ? 'detached HEAD'
            : '';
        item.contextValue = 'soliscodeAiCoder.info.branch';
        item.command = { command: INFO_OPEN_BRANCH, title: 'Open Branch', arguments: [node.id] };
        return item;
      }
      case 'plan': {
        const plan = shownPlan(node, element.planId) ?? findPlan(node, element.planId);
        const item = new vscode.TreeItem(
          plan ? planLabel(plan) : element.planId,
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = `${base}/plan/${element.planId}`;
        item.iconPath = new vscode.ThemeIcon(plan?.type === 'markdown' ? 'markdown' : 'checklist');
        item.description = plan ? planProgress(plan) : '';
        item.contextValue = 'soliscodeAiCoder.info.planGroup';
        return item;
      }
      case 'planEntry': {
        const plan = shownPlan(node, element.planId) ?? findPlan(node, element.planId);
        const entry = plan && 'entries' in plan ? plan.entries[element.index] : undefined;
        const item = new vscode.TreeItem(entry?.content ?? '');
        const icon = planEntryIcon(entry?.status);
        item.id = `${base}/plan/${element.planId}/${element.index}`;
        item.iconPath = new vscode.ThemeIcon(
          icon.icon,
          icon.color ? new vscode.ThemeColor(icon.color) : undefined,
        );
        item.description = entry ? planEntryDescription(entry) : '';
        item.tooltip = entry
          ? `${entry.content}\n\nStatus: ${entry.status ?? '—'} · Priority: ${entry.priority ?? '—'}`
          : '';
        item.contextValue = 'soliscodeAiCoder.info.planEntry';
        return item;
      }
      case 'planDoc': {
        const plan = findPlan(node, element.planId);
        const proposed = isProposedPlanId(element.planId);
        const item = new vscode.TreeItem(planDocLabel(plan));
        item.id = `${base}/plan/${element.planId}/doc`;
        item.iconPath = new vscode.ThemeIcon(proposed ? 'question' : 'markdown');
        item.description = proposed
          ? 'awaiting approval'
          : plan && 'path' in plan && plan.path
            ? plan.path
            : '';
        if (proposed) item.tooltip = 'The plan the agent asks you to approve. Open it to read it.';
        item.contextValue = 'soliscodeAiCoder.info.planDocument';
        item.command = {
          command: INFO_OPEN_PLAN,
          title: 'Open Plan',
          arguments: [node.id, element.planId],
        };
        return item;
      }
      case 'noPlan': {
        const item = new vscode.TreeItem('No plan');
        item.id = `${base}/plan/none`;
        item.iconPath = new vscode.ThemeIcon('circle-slash');
        return item;
      }
      case 'file':
        return this.fileItem(node, element);
      case 'branchChangesUnavailable': {
        const item = new vscode.TreeItem(
          'All branch changes are unavailable (no git repository, or Git is disabled)',
        );
        item.id = `${base}/files/unavailable`;
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
      case 'warning': {
        const item = new vscode.TreeItem(element.message);
        item.id = `${base}/warning`;
        item.iconPath = new vscode.ThemeIcon(
          'warning',
          new vscode.ThemeColor('problemsWarningIcon.foreground'),
        );
        item.tooltip = element.message;
        item.contextValue = 'soliscodeAiCoder.info.warning';
        return item;
      }
      case 'subagent':
        return this.subagentItem(element.sessionId);
    }
  }

  private sectionItem(node: SessionNode, section: InfoSection): vscode.TreeItem {
    const item = new vscode.TreeItem(
      SECTION_LABELS[section],
      vscode.TreeItemCollapsibleState.Expanded,
    );
    item.id = `${node.id}/${section}`;
    item.contextValue = `soliscodeAiCoder.info.section.${section}`;
    if (section === 'files') {
      item.description = this.showsBranchChanges
        ? 'all branch changes'
        : `${node.modifiedFiles.size} by the agent`;
    } else if (section === 'subagents') {
      item.description = `${node.children.length}`;
    } else if (section === 'plan') {
      const count = visiblePlans(node).length;
      item.description = count > 1 ? `${count} plans` : '';
    }
    return item;
  }

  private fileItem(
    node: SessionNode,
    element: Extract<InfoElement, { type: 'file' }>,
  ): vscode.TreeItem {
    const filePath = element.path;
    const cwd = this.store.effectiveRoots(node.id)?.cwd;
    const agentFile = node.modifiedFiles.get(filePath);
    const row = fileRows(node, cwd).find((r) => r.path === filePath);
    const item = new vscode.TreeItem(infoFileUri(node.id, filePath));
    const rel = cwd ? path.relative(cwd, filePath) : filePath;
    item.label = row?.label ?? (rel.startsWith('..') ? filePath : rel);
    item.id = `${node.id}/files/${element.branchView ? 'branch' : 'agent'}/${filePath}`;
    item.description = element.branchView ? (agentFile ? 'agent' : '') : (row?.description ?? '');
    item.tooltip = row?.tooltip ?? filePath;
    item.contextValue = 'soliscodeAiCoder.info.file';
    item.command = {
      command: INFO_OPEN_FILE,
      title: 'Open Changes',
      arguments: [node.id, filePath],
    };
    return item;
  }

  private subagentItem(childId: string): vscode.TreeItem {
    const child = this.node(childId);
    if (!child) return new vscode.TreeItem('(removed)');
    const row = subagentRow(this.store, child);
    const item = new vscode.TreeItem(
      row.label,
      child.children.length
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None,
    );
    item.id = `${childId}/subagent`;
    item.description = row.description;
    item.tooltip = row.tooltip;
    item.iconPath = new vscode.ThemeIcon(row.status.icon, new vscode.ThemeColor(row.status.color));
    item.contextValue = row.contextValue;
    item.accessibilityInformation = { label: `${row.label}, ${row.status.label}` };
    item.command = { command: INFO_CLICK, title: 'Select', arguments: [childId] };
    return item;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
