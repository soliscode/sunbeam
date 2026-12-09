import assert from 'node:assert/strict';
import { type InternalEvent } from '../../src/model/events';
import { findPlan, proposedPlan } from '../../src/model/plans';
import { SessionStore } from '../../src/model/SessionStore';
import { type SessionRecord, type SubagentNode } from '../../src/model/types';
import { DeferredClicks } from '../../src/views/ClickRouter';
import {
  breadcrumb,
  fileRows,
  planDocLabel,
  planEntryIcon,
  planLabel,
  planProgress,
  showNoPlan,
  subagentRow,
  truncate,
  visiblePlans,
} from '../../src/views/infoPresentation';
import { SelectionService } from '../../src/views/SelectionService';
import { MemoryLogger } from '../support/fakes';

const record = (id: string): SessionRecord => ({
  id,
  harnessId: 'h',
  cwd: '/repo',
  additionalDirectories: [],
  pinned: false,
  archived: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
});

function storeWithSession() {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(record('s'), { connected: true });
  return store;
}

const sub = (childId: string, patch: Record<string, unknown>): InternalEvent => ({
  type: 'SubagentUpsert',
  childId,
  patch,
});

suite('info presentation', () => {
  test('plan entry icons by status', () => {
    assert.deepEqual(planEntryIcon('pending'), { icon: 'circle-large-outline' });
    assert.deepEqual(planEntryIcon('in_progress'), { icon: 'loading~spin', color: 'charts.blue' });
    assert.deepEqual(planEntryIcon('completed'), { icon: 'pass-filled', color: 'charts.green' });
    assert.deepEqual(planEntryIcon(undefined), { icon: 'circle-large-outline' });
  });

  test('the latest plan of each kind is shown: document, then checklist; empty plans hidden; "No plan" after a removal (#43, #49)', () => {
    const store = storeWithSession();
    const node = store.get('s')!;
    assert.equal(showNoPlan(node), false, 'never had a plan: no placeholder');
    const md: InternalEvent = {
      type: 'PlanUpsert',
      plan: { planId: 'md', type: 'markdown', content: '\n# Rollout plan\n- a' },
    };
    const items = (content: string): InternalEvent => ({
      type: 'PlanUpsert',
      plan: { planId: 'items', type: 'items', entries: [{ content, status: 'pending' }] },
    });
    store.apply('s', [md]);
    assert.deepEqual(visiblePlans(node).map(planLabel), ['Rollout plan']);
    store.apply('s', [items('First step')]);
    assert.deepEqual(
      visiblePlans(node).map(planLabel),
      ['Rollout plan', 'Checklist'],
      'a checklist shows next to the plan document',
    );
    store.apply('s', [items('Updated step')]);
    assert.deepEqual(visiblePlans(node).map(planLabel), ['Rollout plan', 'Checklist']);
    const checklist = visiblePlans(node)[1];
    assert.equal(
      checklist && 'entries' in checklist ? checklist.entries[0]?.content : undefined,
      'Updated step',
      'an update keeps it',
    );
    store.apply('s', [
      { type: 'PlanUpsert', plan: { planId: 'md2', type: 'markdown', content: '# Second plan' } },
    ]);
    assert.deepEqual(
      visiblePlans(node).map(planLabel),
      ['Second plan', 'Checklist'],
      'a new document replaces the document only',
    );
    assert.ok(node.plans.has('md'), 'the chat keeps every plan');
    store.apply('s', [
      {
        type: 'PlanUpsert',
        plan: { planId: '__legacy', type: 'items', entries: [{ content: 'x' }] },
      },
    ]);
    assert.deepEqual(visiblePlans(node).map(planLabel), ['Second plan', 'Plan']);
    store.apply('s', [
      { type: 'PlanUpsert', plan: { planId: 'empty', type: 'items', entries: [] } },
      { type: 'PlanRemoved', planId: 'md2' },
    ]);
    assert.deepEqual(visiblePlans(node), [], 'an empty or removed plan shows nothing');
    store.apply('s', [items('Again'), { type: 'PlanRemoved', planId: 'items' }]);
    assert.equal(showNoPlan(node), true, 'had a plan, now gone: placeholder');
  });

  test('a finished checklist followed by new entries in the same plan shows only the new ones (#58)', () => {
    const store = storeWithSession();
    // Claude Agent: one checklist plan id; finished tasks stay, the next checklist's tasks are appended.
    const list = (...entries: [string, string][]): InternalEvent => ({
      type: 'PlanUpsert',
      plan: {
        planId: 'checklist',
        type: 'items',
        entries: entries.map(([content, status]) => ({ content, status })),
      },
    });
    const shown = () =>
      visiblePlans(store.get('s')!).flatMap((p) =>
        'entries' in p ? p.entries.map((e) => `${e.content}:${e.status ?? ''}`) : [],
      );
    store.apply('s', [list(['a', 'in_progress'], ['b', 'pending'])]);
    store.apply('s', [
      list(['a', 'completed'], ['b', 'pending']),
      list(['a', 'completed'], ['b', 'pending'], ['c', 'pending']),
    ]);
    assert.deepEqual(
      shown(),
      ['a:completed', 'b:pending', 'c:pending'],
      'unfinished: the list grows',
    );

    store.apply('s', [list(['a', 'completed'], ['b', 'completed'], ['c', 'completed'])]);
    assert.deepEqual(
      shown(),
      ['a:completed', 'b:completed', 'c:completed'],
      'finished: still shown',
    );
    store.apply('s', [
      list(['a', 'completed'], ['b', 'completed'], ['c', 'completed'], ['d', 'in_progress']),
    ]);
    assert.deepEqual(
      shown(),
      ['d:in_progress'],
      'new entries after a finished checklist start a new one',
    );
    assert.equal(
      planProgress(visiblePlans(store.get('s')!)[0]!),
      '0/1 done',
      'progress of the new one',
    );

    store.apply('s', [
      list(
        ['a', 'completed'],
        ['b', 'completed'],
        ['c', 'completed'],
        ['d', 'completed'],
        ['e', 'pending'],
      ),
    ]);
    assert.deepEqual(shown(), ['e:pending'], 'and again');

    store.apply('s', [list(['x', 'pending'])]);
    assert.deepEqual(shown(), ['x:pending'], 'a replaced list shows whole');

    store.apply('s', [list(['x', 'completed']), list(['x', 'completed'], ['y', 'pending'])]);
    assert.deepEqual(shown(), ['y:pending']);
    store.startNewConversation('s');
    store.apply('s', [list(['x', 'completed'], ['y', 'pending'])]);
    assert.deepEqual(shown(), ['x:completed', 'y:pending'], '/clear starts over');
  });

  test('planProgress counts the ACP checklist entries; a Markdown plan has no parsed steps (#49)', () => {
    assert.equal(
      planProgress({
        planId: 'c',
        type: 'items',
        entries: [
          { content: 'a', status: 'completed' },
          { content: 'b', status: 'in_progress' },
        ],
      }),
      '1/2 done',
    );
    assert.equal(planProgress({ planId: 'c', type: 'items', entries: [] }), '');
    assert.equal(
      planProgress({ planId: 'p', type: 'markdown', content: '1. [x] First\n2. Second' }),
      '',
      'steps are not parsed from the plan document',
    );
    assert.equal(planProgress({ planId: 'o', type: 'other', raw: {} }), '');
  });

  test('a new conversation (/clear) and a reconnect clear the shown plan (#43)', () => {
    const store = storeWithSession();
    const plan = (planId: string): InternalEvent => ({
      type: 'PlanUpsert',
      plan: { planId, type: 'items', entries: [{ content: planId }] },
    });
    store.apply('s', [plan('p1')]);
    store.startNewConversation('s');
    const node = store.get('s')!;
    assert.deepEqual(visiblePlans(node), []);
    assert.equal(showNoPlan(node), false, 'no placeholder after /clear');
    store.apply('s', [plan('p2')]);
    store.beginReconnect('s', 'keep');
    assert.deepEqual(visiblePlans(store.get('s')!), [], 'keep-mode reconnect');
    store.beginReconnect('s', 'replay');
    store.apply('s', [plan('p3')]);
    assert.deepEqual(visiblePlans(store.get('s')!), [], 'replayed plans are not shown');
    assert.ok(store.get('s')?.plans.has('p3'), 'but kept for the chat');
    store.endReplay('s', true);
    store.apply('s', [plan('p4')]);
    assert.deepEqual(
      visiblePlans(store.get('s')!).map((p) => p.planId),
      ['p4'],
      'live plans show',
    );
  });

  test('file rows are relative to the cwd (absolute outside), with edit counts', () => {
    const store = storeWithSession();
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 't',
        replace: true,
        patch: {
          kind: 'edit',
          status: 'completed',
          content: [
            { type: 'diff', path: '/repo/src/b.ts', oldText: 'a', newText: 'b' },
            { type: 'diff', path: '/elsewhere/x.ts', newText: 'x' },
          ],
        },
      },
    ]);
    const rows = fileRows(store.get('s')!, '/repo');
    assert.deepEqual(
      rows.map((r) => [r.label, r.description]),
      [
        ['/elsewhere/x.ts', '1 edit'],
        ['src/b.ts', '1 edit'],
      ],
    );
  });

  test('subagent rows: worktree badge, "—" without state, cancel token, tooltip', () => {
    const store = storeWithSession();
    store.apply('s', [
      sub('wt', {
        title: 'Worker',
        description: 'Builds the thing',
        cwd: '/repo/.wt',
        state: { state: 'running' },
        canCancel: true,
      }),
      sub('plain', {}),
    ]);
    (store.get('wt') as SubagentNode).isWorktree = true;
    const wt = subagentRow(store, store.get('wt')!);
    assert.equal(wt.label, 'Worker');
    assert.equal(wt.description, '$(git-branch) Builds the thing');
    assert.equal(wt.contextValue, 'soliscodeAiCoder.info.subagent.worktree cancellable');
    assert.equal(wt.status.icon, 'loading~spin');
    assert.match(wt.tooltip, /Working directory: \/repo\/\.wt/);
    const plain = subagentRow(store, store.get('plain')!);
    assert.equal(plain.label, 'plain');
    assert.equal(plain.description, '—');
    assert.equal(plain.status.icon, 'ellipsis');
    assert.equal(plain.contextValue, 'soliscodeAiCoder.info.subagent');
  });

  test('breadcrumb and truncation', () => {
    const store = storeWithSession();
    store.apply('s', [sub('c', { title: 'Child' })]);
    assert.equal(
      breadcrumb(store, ['s', 'c'], (id) =>
        id === 's' ? 'A very long session title indeed' : 'Child',
      ),
      'A very long session tit… › Child',
    );
    assert.equal(truncate('a  b\n c', 10), 'a b c');
  });
});

suite('SelectionService drill stack', () => {
  test('select resets, drill pushes, back pops, backToRoot', () => {
    const sel = new SelectionService();
    let changes = 0;
    sel.onDidChange(() => changes++);
    sel.set('s');
    sel.drill('c');
    sel.drill('g');
    assert.deepEqual(sel.path, ['s', 'c', 'g']);
    assert.equal(sel.focusedId, 'g');
    assert.equal(sel.drilled, true);
    assert.equal(sel.back(), true);
    assert.equal(sel.focusedId, 'c');
    sel.drill('g');
    sel.backToRoot();
    assert.deepEqual(sel.path, ['s']);
    assert.equal(sel.back(), false);
    sel.drill('c');
    sel.set('other');
    assert.deepEqual(sel.path, ['other'], 'selecting another session resets the stack');
    assert.equal(changes, 8);
  });

  test('prune pops to the nearest existing ancestor; keepDepth caps', () => {
    const sel = new SelectionService();
    sel.set('s');
    sel.drill('c');
    sel.drill('g');
    sel.prune((id) => id !== 'c');
    assert.deepEqual(sel.path, ['s'], 'removing c also drops its descendant g');
    sel.drill('c');
    sel.prune(() => true, 1);
    assert.deepEqual(sel.path, ['s'], 'session closed: back to the session');
  });
});

suite('DeferredClicks', () => {
  function fakeScheduler() {
    const timers: { fn: () => void; cancelled: boolean }[] = [];
    return {
      timers,
      schedule: (fn: () => void) => {
        const t = { fn, cancelled: false };
        timers.push(t);
        return { cancel: () => (t.cancelled = true) };
      },
      fire: () => {
        for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
      },
    };
  }

  test('single click runs after the window; a second click turns it into a double click', () => {
    const clock = fakeScheduler();
    const clicks = new DeferredClicks(() => 400, clock.schedule);
    const log: string[] = [];
    const push = (entry: string) => () => {
      log.push(entry);
    };
    clicks.click('a', push('single a'), push('double a'));
    assert.equal(log.length, 0, 'single click waits');
    clock.fire();
    assert.deepEqual(log, ['single a']);

    clicks.click('a', push('single a'), push('double a'));
    clicks.click('a', push('single a'), push('double a'));
    clock.fire();
    assert.deepEqual(log, ['single a', 'double a'], 'no single action for a double click');

    clicks.click('a', push('single a'), push('double a'));
    clicks.click('b', push('single b'), push('double b'));
    clock.fire();
    assert.deepEqual(log.at(-1), 'single b', 'clicking another row replaces the pending click');
    assert.equal(log.filter((l) => l === 'single a').length, 1);
  });
});

suite('SessionStore phase 4 additions', () => {
  test('removing a subagent drops it from its parent; branch setter', () => {
    const store = storeWithSession();
    store.apply('s', [sub('c', {})]);
    store.apply('c', [sub('g', {})]);
    store.removeSession('c');
    assert.deepEqual(store.get('s')!.children, []);
    assert.equal(store.get('g'), undefined);
    store.setBranch('s', 'feature/x');
    assert.equal(store.getSession('s')!.branch, 'feature/x');
  });
});

suite('proposed plan while a plan-mode plan awaits approval (#31)', () => {
  // Claude Agent ACP's ExitPlanMode tool call: "Approve Plan", kind switch_mode, the plan in rawInput.
  const approvePlan = (id: string, plan: unknown, status = 'pending'): InternalEvent => ({
    type: 'ToolCallUpsert',
    toolCallId: id,
    replace: true,
    patch: { title: 'Approve Plan', kind: 'switch_mode', status, rawInput: { plan } },
  });

  test('shown first while the tool call is open and the turn is active, opened as a document', () => {
    const store = storeWithSession();
    const node = store.get('s')!;
    store.apply('s', [
      {
        type: 'PlanUpsert',
        plan: { planId: 'plan', type: 'items', entries: [{ content: 'Old checklist' }] },
      },
      approvePlan('exit-1', '  # Refactor\n\n1. Split the module\n'),
    ]);
    assert.equal(proposedPlan(node), undefined, 'idle session: nothing awaits approval');

    store.setPromptInFlight('s', true);
    const proposed = proposedPlan(node);
    assert.deepEqual(proposed, {
      planId: 'proposed:exit-1',
      type: 'markdown',
      content: '# Refactor\n\n1. Split the module',
    });
    assert.deepEqual(
      visiblePlans(node).map((p) => p.planId),
      ['proposed:exit-1', 'plan'],
    );
    assert.equal(planLabel(proposed), 'Proposed plan');
    assert.equal(planDocLabel(proposed), 'Proposed plan');
    assert.equal(planDocLabel(node.plans.get('plan')), 'Plan document');
    assert.deepEqual(findPlan(node, 'proposed:exit-1'), proposed, 'the document resolves');
    assert.equal(findPlan(node, 'proposed:other'), undefined);
  });

  test('approval replaces it with the agent plan; rejection or the end of the turn removes it', () => {
    const store = storeWithSession();
    const node = store.get('s')!;
    store.setPromptInFlight('s', true);
    store.apply('s', [approvePlan('exit-1', 'Plan A')]);
    assert.equal(proposedPlan(node)?.content, 'Plan A');

    store.apply('s', [approvePlan('exit-1', 'Plan A', 'failed')]);
    assert.equal(proposedPlan(node), undefined, 'rejected');

    store.apply('s', [approvePlan('exit-2', 'Plan B')]);
    assert.equal(proposedPlan(node)?.planId, 'proposed:exit-2', 'a revised plan');
    store.apply('s', [
      approvePlan('exit-2', 'Plan B', 'completed'),
      { type: 'PlanUpsert', plan: { planId: 'plan-mode', type: 'markdown', content: 'Plan B' } },
    ]);
    assert.deepEqual(
      visiblePlans(node).map((p) => p.planId),
      ['plan-mode'],
      'approved: the agent publishes it',
    );

    store.apply('s', [approvePlan('exit-3', 'Plan C')]);
    store.setPromptInFlight('s', false);
    assert.equal(proposedPlan(node), undefined, 'the turn ended');
  });

  test('only switch_mode tool calls with plan text count', () => {
    const store = storeWithSession();
    const node = store.get('s')!;
    store.setPromptInFlight('s', true);
    store.apply('s', [
      approvePlan('blank', '   '),
      approvePlan('not-text', { steps: [] }),
      {
        type: 'ToolCallUpsert',
        toolCallId: 'enter',
        replace: true,
        patch: { title: 'Enter plan mode', kind: 'switch_mode', status: 'pending', rawInput: {} },
      },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'edit',
        replace: true,
        patch: { kind: 'edit', status: 'pending', rawInput: { plan: 'not a plan-mode exit' } },
      },
    ]);
    assert.equal(proposedPlan(node), undefined);
  });
});
