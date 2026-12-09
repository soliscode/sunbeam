import assert from 'node:assert/strict';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SolisCodeApi } from '../../src/extension';
import { type InfoElement } from '../../src/views/InfoTreeProvider';
import { MemorySink, ScriptedBroker, waitFor } from '../support/fakes';
import { ensureRepo, ensureWorktree } from '../support/gitRepo';
import { mockLaunch } from '../support/mockAgent';

const EXTENSION_ID = 'soliscode.soliscode-ai-coder';

interface Row {
  label: string;
  description: string;
  icon?: string | undefined;
  contextValue?: string | undefined;
  children: Row[];
}

suite('Session Info panel (integration)', () => {
  let api: SolisCodeApi;
  let workspace: string;
  let sessionId: string;
  /** Subagent ids are per session in the scenario (`child-wt-<sessionId>`), so suites never collide. */
  const wt = () => `child-wt-${sessionId}`;
  const plain = () => `child-plain-${sessionId}`;
  const sinks: MemorySink[] = [];
  const config = () => vscode.workspace.getConfiguration('soliscodeAiCoder');
  const provider = () => api.infoPanel.provider;

  /** Renders the Info tree (or a subtree) as plain rows. */
  async function rows(element?: InfoElement): Promise<Row[]> {
    const out: Row[] = [];
    for (const child of await provider().getChildren(element)) {
      const item = await provider().getTreeItem(child);
      const label = typeof item.label === 'string' ? item.label : (item.label?.label ?? '');
      out.push({
        label,
        description: typeof item.description === 'string' ? item.description : '',
        icon: item.iconPath instanceof vscode.ThemeIcon ? item.iconPath.id : undefined,
        contextValue: item.contextValue,
        children: await rows(child),
      });
    }
    return out;
  }
  const section = (tree: Row[], label: string) => tree.find((r) => r.label === label);
  const labels = (list: Row[] | undefined) => (list ?? []).map((r) => r.label);

  async function settle(): Promise<void> {
    api.store.flush();
    await api.store.settled();
  }

  async function selectSession(id: string): Promise<void> {
    await api.sessionsPanel.select(id);
    await waitFor(() => api.selection.sessionId === id, 3000, `select ${id}`);
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SolisCodeApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    // A repository with a linked worktree for the worktree subagent.
    ensureRepo(workspace);
    ensureWorktree(workspace, '.worktrees/wt1', 'wt1');
    api.setInteractionBroker(new ScriptedBroker());
    api.connections.setLogSinkFactory(() => {
      const sink = new MemorySink();
      sinks.push(sink);
      return sink;
    });
    await config().update('log.level', 'trace', vscode.ConfigurationTarget.Global);
    const launch = mockLaunch('info-v1');
    await config().update(
      'harnesses',
      [
        {
          id: 'mock-info',
          displayName: 'Mock info',
          command: launch.command,
          args: launch.args,
          env: launch.env,
        },
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-info'), 5000, 'info harness');

    const session = await api.sessions.startSession('mock-info', workspace);
    sessionId = session.id;
    await api.sessions.prompt(sessionId, 'go');
    await settle();
    await selectSession(sessionId);
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('log.level', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('lives in its own view container (secondary side bar) and follows the selection', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.soliscodeAiCoderInfo');
    assert.equal(api.selection.focusedId, sessionId);
    const tree = await rows();
    // The workspace is a git repository on `main`, so the Branch section is there from the start.
    assert.deepEqual(labels(tree), ['Branch', 'Plan', 'Modified Files', 'Subagents']);
  });

  test('the latest plan of each kind shows, with its steps; it updates live; removing it leaves "No plan" (#43, #49)', async () => {
    // The scenario sends a checklist, a markdown plan and a temporary checklist, then removes the temporary one.
    let plan = section(await rows(), 'Plan')!;
    assert.deepEqual(
      labels(plan.children),
      ['step one', 'step two', 'Plan document'],
      'the markdown plan with its steps; the newest checklist was removed',
    );
    api.store.apply(sessionId, [{ type: 'PlanRemoved', planId: 'plan-md' }]);
    await settle();
    plan = section(await rows(), 'Plan')!;
    assert.deepEqual(labels(plan.children), ['No plan'], 'every shown plan was removed');

    api.store.apply(sessionId, [
      {
        type: 'PlanUpsert',
        plan: { planId: 'plan-md', type: 'markdown', content: '# Rollout\n\n- staged' },
      },
    ]);
    await settle();
    plan = section(await rows(), 'Plan')!;
    assert.deepEqual(
      labels(plan.children),
      ['staged', 'Plan document'],
      'a single markdown plan: its steps and its document',
    );

    // The markdown plan has no path: a read-only virtual document, shown in the Markdown preview.
    await vscode.commands.executeCommand('soliscodeAiCoder.info.openPlan', sessionId, 'plan-md');
    const planDoc = () =>
      vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'soliscode-plan');
    await waitFor(() => planDoc() !== undefined, 5000, 'plan document loaded by the preview');
    assert.match(planDoc()?.getText() ?? '', /# Rollout/);
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(tab?.input instanceof vscode.TabInputWebview, 'rendered in the Markdown preview');
    assert.match(tab.input.viewType, /markdown\.preview/);

    api.store.apply(sessionId, [
      {
        type: 'PlanUpsert',
        plan: {
          planId: 'plan-items',
          type: 'items',
          entries: [
            { content: 'Design the panel', priority: 'high', status: 'completed' },
            { content: 'Write the tests', priority: 'medium', status: 'in_progress' },
          ],
        },
      },
    ]);
    await settle();
    plan = section(await rows(), 'Plan')!;
    const flat = (r: Row) => [r.label, r.icon, r.description];
    assert.deepEqual(
      plan.children.map(flat),
      [
        ['Rollout', 'markdown', '0/1 done'],
        ['Checklist', 'checklist', '1/2 done'],
      ],
      'the checklist shows next to the markdown plan',
    );
    assert.deepEqual(plan.children[1]?.children.map(flat), [
      ['Design the panel', 'pass-filled', 'high'],
      ['Write the tests', 'loading~spin', 'medium'],
    ]);
  });

  test('modified files come from diff content and from completed edit tool-call locations', async () => {
    const files = section(await rows(), 'Modified Files')!;
    assert.deepEqual(
      files.children.map((r) => [r.label, r.description, r.contextValue]),
      [
        ['a.txt', '1 edit', 'soliscodeAiCoder.info.file'],
        ['src/loc.ts', '1 edit', 'soliscodeAiCoder.info.file'],
      ],
    );
  });

  test('nested subagents render with states, including no state', async () => {
    const subagents = section(await rows(), 'Subagents')!;
    const [worker, explorer] = subagents.children;
    assert.equal(worker?.label, 'Worktree worker');
    assert.equal(worker.icon, 'loading~spin');
    assert.match(worker.description, /^\$\(git-branch\) /, 'worktree badge');
    assert.equal(worker.contextValue, 'soliscodeAiCoder.info.subagent.worktree cancellable');
    assert.deepEqual(
      worker.children.map((r) => [r.label, r.icon, r.description]),
      [['Test runner', 'ellipsis', '—']],
      'grandchild without state',
    );
    assert.equal(explorer?.label, 'Explorer');
    assert.equal(explorer.icon, 'pass-filled', 'finished with end_turn, not viewed yet (§6.4)');
    assert.equal(explorer.contextValue, 'soliscodeAiCoder.info.subagent', 'no cancel offered');
  });

  test('Cancel is offered only when allowed and sends session/cancel with the child id', async () => {
    const mark = sinks.map((s) => s.lines.length);
    await vscode.commands.executeCommand('soliscodeAiCoder.info.cancelSubagent', wt());
    await waitFor(
      () =>
        sinks.some((s, i) => s.lines.slice(mark[i] ?? 0).some((l) => l.includes('session/cancel'))),
      3000,
      'cancel traffic',
    );
    const traffic = sinks.map((s, i) => s.lines.slice(mark[i] ?? 0).join('\n')).join('\n');
    assert.ok(
      new RegExp(`"method": "session/cancel"[\\s\\S]*?"sessionId": "${wt()}"`).test(traffic),
      'cancel names the child',
    );
    await assert.rejects(api.sessions.cancel(plain()), /cannot be cancelled/);
  });

  test('drill into a worktree subagent, Back, double click, reset and removal', async () => {
    // Single click on a worktree subagent drills in (after the double-click window).
    await vscode.commands.executeCommand('soliscodeAiCoder.info.click', wt());
    await waitFor(() => api.selection.focusedId === wt(), 3000, 'drill-in');
    // The session keeps its folder name; the agent's title ("Info session") is not used (#34).
    assert.equal(
      api.infoPanel.treeView.description,
      `${path.basename(workspace)} › Worktree worker`,
    );
    let tree = await rows();
    assert.deepEqual(labels(tree), ['Branch', 'Plan', 'Modified Files', 'Subagents']);
    assert.deepEqual(
      section(tree, 'Branch')?.children.map((r) => [r.label, r.description]),
      [['wt1', 'base: main']],
      'the worktree branch, based on the parent branch',
    );
    assert.deepEqual(labels(section(tree, 'Plan')?.children), ['child step']);
    assert.deepEqual(
      labels(section(tree, 'Modified Files')?.children),
      ['x.ts'],
      'relative to the worktree',
    );
    assert.deepEqual(labels(section(tree, 'Subagents')?.children), ['Test runner']);

    // Back restores the parent.
    await vscode.commands.executeCommand('soliscodeAiCoder.info.back');
    assert.equal(api.selection.focusedId, sessionId);
    assert.equal(api.infoPanel.treeView.description, '');

    // A non-worktree subagent never drills; a double click opens its chat.
    await vscode.commands.executeCommand('soliscodeAiCoder.info.click', plain());
    await vscode.commands.executeCommand('soliscodeAiCoder.info.click', plain());
    assert.ok(api.chat.isOpen(plain()), 'double click opens the subagent chat');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(api.selection.focusedId, sessionId, 'no drill-in');

    // Selecting another session resets the stack.
    await vscode.commands.executeCommand('soliscodeAiCoder.info.drillIn', wt());
    assert.equal(api.selection.drilled, true);
    const other = await api.sessions.startSession('mock-info', workspace);
    await selectSession(other.id);
    assert.deepEqual(api.selection.path, [other.id]);

    // A drilled subagent that disappears pops to the nearest existing ancestor.
    await selectSession(sessionId);
    await vscode.commands.executeCommand('soliscodeAiCoder.info.drillIn', wt());
    assert.deepEqual(api.selection.path, [sessionId, wt()]);
    api.store.removeSession(wt());
    await settle();
    await waitFor(() => api.selection.path.length === 1, 3000, 'pop after removal');
    assert.equal(api.selection.focusedId, sessionId);
    tree = await rows();
    assert.deepEqual(labels(section(tree, 'Subagents')?.children), ['Explorer']);
  });

  test('Branch section shows the git branch and the base captured at session start', async () => {
    assert.equal(api.store.getSession(sessionId)?.record.baseRef, 'main');
    const branch = section(await rows(), 'Branch');
    assert.deepEqual(
      branch?.children.map((r) => [r.label, r.description, r.contextValue]),
      [['main', 'base: main', 'soliscodeAiCoder.info.branch']],
    );
  });
});
