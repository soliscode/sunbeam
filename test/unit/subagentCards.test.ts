import assert from 'node:assert/strict';
import { chatItems, type ChatContext } from '../../src/chat/chatPresentation';
import { type ChatItem } from '../../src/chat/webview/protocol';
import { createV1Adapter } from '../../src/model/adapters/adapters';
import { SessionStore } from '../../src/model/SessionStore';
import { type SessionRecord } from '../../src/model/types';
import { MemoryLogger } from '../support/fakes';

function record(id: string): SessionRecord {
  return {
    id,
    harnessId: 'mock',
    cwd: '/repo',
    additionalDirectories: [],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  };
}

function setup(): { store: SessionStore; ctx: ChatContext } {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(record('s'), { connected: true });
  return { store, ctx: { store, harnessDisplayName: () => 'Mock Harness' } };
}

function only<K extends ChatItem['kind']>(
  items: ChatItem[],
  kind: K,
): Extract<ChatItem, { kind: K }>[] {
  return items.filter((i): i is Extract<ChatItem, { kind: K }> => i.kind === kind);
}

suite('collapsible subagent cards (#260)', () => {
  test('a subagent card holds its state, counts, files, prompt and result', () => {
    const { store, ctx } = setup();
    store.apply('s', [
      { type: 'MessageUpsert', role: 'user', messageId: 'u1', text: 'go' },
      {
        type: 'SubagentUpsert',
        childId: 'c',
        patch: { title: 'Explorer', description: 'Finds files', state: { state: 'running' } },
      },
      {
        type: 'SessionMessage',
        messageId: 'tu-1',
        senderSessionId: 's',
        recipientSessionId: 'c',
        text: 'Find the config',
        chunk: false,
      },
    ]);
    store.apply('c', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'e1',
        replace: true,
        patch: {
          title: 'Edit a.txt',
          kind: 'edit',
          status: 'completed',
          content: [{ type: 'diff', path: '/repo/a.txt', oldText: 'x\n', newText: 'y\n' }],
        },
      },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'r1',
        replace: true,
        patch: { title: 'Read b.txt', kind: 'read', status: 'completed' },
      },
      { type: 'MessageChunk', role: 'agent', messageId: 'm1', text: 'Working on it' },
    ]);
    let items = chatItems(ctx, store.get('s')!);
    assert.deepEqual(
      items.map((i) => i.kind),
      ['user', 'subagent'],
      'the prompt to the subagent goes in its card, not the chat',
    );
    let card = only(items, 'subagent')[0]!;
    assert.equal(card.title, 'Explorer');
    assert.equal(card.description, 'Finds files');
    assert.equal(card.status.label, 'Running');
    assert.equal(card.waiting, false);
    assert.equal(card.toolCalls, 2);
    assert.deepEqual(card.files, [{ label: 'a.txt', path: '/repo/a.txt' }]);
    assert.equal(card.prompt, 'Find the config');
    assert.equal(card.result, 'Working on it', 'without a reply, its last agent message');

    store.apply('s', [
      {
        type: 'SessionMessage',
        messageId: 'tu-1-reply',
        senderSessionId: 'c',
        recipientSessionId: 's',
        text: 'Found it in config.json',
        chunk: false,
      },
    ]);
    store.apply('c', [{ type: 'StateChanged', state: { state: 'idle', stopReason: 'end_turn' } }]);
    items = chatItems(ctx, store.get('s')!);
    assert.deepEqual(
      items.map((i) => i.kind),
      ['user', 'subagent'],
    );
    card = only(items, 'subagent')[0]!;
    assert.equal(card.result, 'Found it in config.json', 'the reply is its result');
    assert.match(card.status.label, /^Idle/);
  });

  test('a subagent waiting for input (or with a waiting subagent) is marked waiting', () => {
    const { store, ctx } = setup();
    store.apply('s', [
      { type: 'SubagentUpsert', childId: 'c', patch: { title: 'A', state: { state: 'running' } } },
    ]);
    store.apply('c', [
      { type: 'SubagentUpsert', childId: 'g', patch: { title: 'B', state: { state: 'running' } } },
    ]);
    const card = () => only(chatItems(ctx, store.get('s')!), 'subagent')[0]!;
    assert.equal(card().waiting, false);
    store.apply('g', [{ type: 'StateChanged', state: { state: 'requires_action' } }]);
    assert.equal(card().waiting, true, 'a nested subagent waits');
    store.apply('g', [{ type: 'StateChanged', state: { state: 'idle', stopReason: 'end_turn' } }]);
    store.apply('c', [{ type: 'StateChanged', state: { state: 'requires_action' } }]);
    assert.equal(card().waiting, true);
  });

  test('messages with other sessions stay in the chat', () => {
    const { store, ctx } = setup();
    store.addSession(record('other'), { connected: true });
    store.apply('s', [
      {
        type: 'SessionMessage',
        messageId: 'x',
        senderSessionId: 's',
        recipientSessionId: 'other',
        text: 'hello',
        chunk: false,
      },
    ]);
    const items = chatItems(ctx, store.get('s')!);
    assert.deepEqual(
      items.map((i) => i.kind),
      ['sessionMessage'],
    );
  });

  test("an Agent/Task card holds its subagent's tool calls, nested to any depth", () => {
    const { store, ctx } = setup();
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'task',
        replace: true,
        patch: { title: 'Task: explore', kind: 'think', status: 'in_progress' },
      },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'r1',
        replace: true,
        patch: { title: 'Read a.txt', kind: 'read', status: 'completed', parentToolCallId: 'task' },
      },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'inner',
        replace: true,
        patch: {
          title: 'Task: deeper',
          kind: 'think',
          status: 'completed',
          parentToolCallId: 'task',
        },
      },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'r2',
        replace: true,
        patch: {
          title: 'Read b.txt',
          kind: 'read',
          status: 'completed',
          parentToolCallId: 'inner',
        },
      },
      // A progress update without `_meta` keeps the parent.
      { type: 'ToolCallUpsert', toolCallId: 'r1', replace: false, patch: { status: 'completed' } },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'orphan',
        replace: true,
        patch: { title: 'Read c.txt', kind: 'read', status: 'completed', parentToolCallId: 'gone' },
      },
    ]);
    const tools = only(chatItems(ctx, store.get('s')!), 'tool');
    assert.deepEqual(
      tools.map((t) => t.toolCallId),
      ['task', 'orphan'],
      'a call whose parent is not shown stays at the top',
    );
    const task = tools[0]!;
    assert.deepEqual(
      task.nested?.map((t) => t.toolCallId),
      ['r1', 'inner'],
    );
    assert.deepEqual(
      task.nested[1]?.nested?.map((t) => t.toolCallId),
      ['r2'],
    );
    assert.equal(tools[1]!.nested, undefined);
  });

  test('a cycle of parents does not loop', () => {
    const { store, ctx } = setup();
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'a',
        replace: true,
        patch: { title: 'A', parentToolCallId: 'b' },
      },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'b',
        replace: true,
        patch: { title: 'B', parentToolCallId: 'a' },
      },
    ]);
    // Neither nests in the other: both stay at the top.
    const tools = only(chatItems(ctx, store.get('s')!), 'tool');
    assert.deepEqual(
      tools.map((t) => [t.toolCallId, t.nested]),
      [
        ['a', undefined],
        ['b', undefined],
      ],
    );
  });

  test('the adapter reads Claude Agent’s parentToolUseId', () => {
    const a = createV1Adapter(new MemoryLogger());
    const [event] = a.adapt({
      sessionUpdate: 'tool_call',
      toolCallId: 'r1',
      title: 'Read',
      _meta: { claudeCode: { parentToolUseId: 'task', toolName: 'Read' } },
    });
    assert.ok(event?.type === 'ToolCallUpsert');
    assert.equal(event.patch.parentToolCallId, 'task');
    const [plain] = a.adapt({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', _meta: {} });
    assert.ok(plain?.type === 'ToolCallUpsert');
    assert.equal('parentToolCallId' in plain.patch, false);
  });
});
