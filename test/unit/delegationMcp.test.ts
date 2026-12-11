import assert from 'node:assert/strict';
import { BuiltinMcpHost, type McpConnection } from '../../src/mcp/BuiltinMcpHost';
import { createSunbeamMcpServer } from '../../src/mcp/ide/ideServer';
import { type IdeContextSource } from '../../src/mcp/ide/ideContext';
import { LoopbackMcpServer } from '../../src/mcp/LoopbackMcpServer';
import {
  type AgentChoice,
  type DelegateRequest,
  type DelegateSummary,
  type DelegationPort,
} from '../../src/mcp/delegation/delegationControl';
import { type DelegateTurnResult } from '../../src/model/DelegateSessions';
import { MemoryLogger } from '../support/fakes';
import { connect, type ToolResult } from '../support/mcpClient';

const DELEGATION_TOOLS = [
  'continue',
  'delegate',
  'end_delegate',
  'get_delegate_result',
  'list_agents',
];

const noIde: IdeContextSource = {
  diagnostics: () => [],
  activeEditor: () => undefined,
  openEditors: () => [],
  terminalRuns: () => [],
};

const parse = (r: ToolResult) => JSON.parse(r.content[0]?.text ?? '{}') as Record<string, unknown>;

const done = (delegateId: string, over: Partial<DelegateTurnResult> = {}): DelegateTurnResult => ({
  delegateId,
  state: 'done',
  reply: 'All done.',
  stopReason: 'end_turn',
  changedFiles: ['a.ts'],
  cost: { amount: 0.02, currency: 'USD' },
  durationMs: 1200,
  ...over,
});

const summary = (over: Partial<DelegateSummary> & { id: string }): DelegateSummary => ({
  title: over.id,
  harnessId: 'codex-acp',
  harness: 'Codex',
  cwd: '/w',
  turnState: 'done',
  connected: false,
  ...over,
});

/** A scriptable port that records what the tools did. */
class FakePort implements DelegationPort {
  agentList: AgentChoice[] = [
    {
      id: 'codex-acp',
      name: 'Codex',
      presets: [{ id: 'fast', label: 'Fast' }],
      keepsDelegateAlive: false,
    },
    { id: 'gemini', name: 'Gemini', presets: [], keepsDelegateAlive: undefined },
  ];
  /** Delegates by caller. */
  byCaller = new Map<string, DelegateSummary[]>([
    ['s1', [summary({ id: 'd1' }), summary({ id: 'd2', turnState: 'interrupted' })]],
    ['s2', [summary({ id: 'other' })]],
  ]);
  delegateIds = new Set(['d1', 'd2', 'other']);
  max = 0;
  runningCount = 0;
  started: { callerId: string; request: DelegateRequest }[] = [];
  continued: { id: string; prompt: string }[] = [];
  ended: string[] = [];
  /** The next turn's outcome; a pending promise keeps it running. */
  next: Promise<DelegateTurnResult> | undefined;
  runningTurns = new Map<string, Promise<DelegateTurnResult>>();
  results = new Map<string, DelegateTurnResult>();
  startError: Error | undefined;

  agents() {
    return this.agentList;
  }
  isDelegate(id: string) {
    return this.delegateIds.has(id);
  }
  delegates(callerId: string) {
    return this.byCaller.get(callerId) ?? [];
  }
  runningFor() {
    return this.runningCount;
  }
  maxRunning() {
    return this.max;
  }
  /** Old id → new id (a delegate started fresh on reconnect). */
  replacedIds = new Map<string, string>();
  currentId(id: string) {
    return this.replacedIds.get(id) ?? id;
  }
  private track(id: string, turn: Promise<DelegateTurnResult>) {
    this.runningTurns.set(id, turn);
    void turn.then((r) => {
      this.runningTurns.delete(id);
      this.results.set(id, r);
    });
    return turn;
  }
  start(callerId: string, request: DelegateRequest) {
    if (this.startError) return Promise.reject(this.startError);
    this.started.push({ callerId, request });
    const id = 'new';
    this.delegateIds.add(id);
    this.byCaller.set(callerId, [
      ...this.delegates(callerId),
      summary({ id, turnState: 'running' }),
    ]);
    const turn = this.track(id, this.next ?? Promise.resolve(done(id)));
    return Promise.resolve({ delegateId: id, done: turn });
  }
  continue(id: string, prompt: string) {
    this.continued.push({ id, prompt });
    return this.track(id, this.next ?? Promise.resolve(done(id, { reply: `re: ${prompt}` })));
  }
  running(id: string) {
    return this.runningTurns.get(id);
  }
  lastResult(id: string) {
    return this.results.get(id);
  }
  end(id: string) {
    this.ended.push(id);
    return Promise.resolve();
  }
}

suite('built-in MCP (#29): delegation tools', function () {
  this.timeout(20_000);
  let loopback: LoopbackMcpServer;
  let port: FakePort;
  let caller: string | undefined;
  let client: Awaited<ReturnType<typeof connect>>;

  setup(async () => {
    loopback = new LoopbackMcpServer(new MemoryLogger());
    port = new FakePort();
    caller = 's1';
    client = await connect(loopback, () =>
      createSunbeamMcpServer({
        roots: ['/w'],
        delegation: { port, caller: () => caller, waitMs: () => 200 },
        version: '0',
      }),
    );
  });

  teardown(async () => {
    await client.close();
    await loopback.dispose();
  });

  test('the tools; a session still starting or a delegate cannot use them', async () => {
    assert.deepEqual(await client.tools(), DELEGATION_TOOLS);
    caller = undefined;
    const starting = await client.call('list_agents');
    assert.equal(starting.isError, true);
    assert.match(starting.content[0]?.text ?? '', /still starting/);
    caller = 'd1';
    const nested = await client.call('delegate', { agent: 'codex-acp', prompt: 'x' });
    assert.equal(nested.isError, true);
    assert.match(nested.content[0]?.text ?? '', /cannot delegate further/);
    assert.deepEqual(port.started, []);
  });

  test("list_agents: the agents, and only this session's delegates", async () => {
    const r = parse(await client.call('list_agents'));
    assert.deepEqual(r['agents'], [
      {
        id: 'codex-acp',
        name: 'Codex',
        presets: [{ id: 'fast', label: 'Fast' }],
        keepsDelegateAlive: false,
      },
      { id: 'gemini', name: 'Gemini', presets: [], keepsDelegateAlive: null },
    ]);
    assert.deepEqual(
      (r['delegates'] as { delegateId: string }[]).map((d) => d.delegateId),
      ['d1', 'd2'],
    );
  });

  test('delegate: waits for the answer and returns the turn outcome', async () => {
    const r = await client.call('delegate', {
      agent: 'codex-acp',
      prompt: 'Fix the parser.\nDetails follow.',
      preset: 'fast',
      worktree: true,
    });
    assert.equal(r.isError, undefined, r.content[0]?.text);
    assert.deepEqual(parse(r), {
      delegateId: 'new',
      state: 'done',
      reply: 'All done.',
      stopReason: 'end_turn',
      changedFiles: ['a.ts'],
      cost: { amount: 0.02, currency: 'USD' },
      durationMs: 1200,
    });
    assert.deepEqual(port.started, [
      {
        callerId: 's1',
        request: {
          harnessId: 'codex-acp',
          presetId: 'fast',
          prompt: 'Fix the parser.\nDetails follow.',
          title: 'Fix the parser. · Codex',
          worktree: true,
        },
      },
    ]);
  });

  test('delegate: unknown agent or preset, the running cap and a failed start are tool errors', async () => {
    const unknown = await client.call('delegate', { agent: 'nope', prompt: 'x' });
    assert.match(unknown.content[0]?.text ?? '', /Unknown agent "nope"/);
    const preset = await client.call('delegate', { agent: 'gemini', prompt: 'x', preset: 'p' });
    assert.match(preset.content[0]?.text ?? '', /no start preset "p"/);
    port.max = 2;
    port.runningCount = 2;
    const capped = await client.call('delegate', { agent: 'gemini', prompt: 'x' });
    assert.equal(capped.isError, true);
    assert.match(capped.content[0]?.text ?? '', /sunbeam\.delegation\.maxRunning/);
    port.runningCount = 1;
    port.startError = new Error('spawn failed');
    const failed = await client.call('delegate', { agent: 'gemini', prompt: 'x' });
    assert.match(failed.content[0]?.text ?? '', /could not start: spawn failed/);
    assert.deepEqual(port.started, []);
  });

  test('a long turn answers running; get_delegate_result waits again and returns it', async () => {
    let finish!: (r: DelegateTurnResult) => void;
    port.next = new Promise((resolve) => (finish = resolve));
    const first = parse(await client.call('delegate', { agent: 'gemini', prompt: 'Slow task' }));
    assert.equal(first['state'], 'running');
    assert.equal(first['delegateId'], 'new');
    assert.equal(
      parse(await client.call('get_delegate_result', { delegateId: 'new' }))['state'],
      'running',
    );
    const late = client.call('get_delegate_result', { delegateId: 'new' });
    finish(done('new', { reply: 'Finally.' }));
    assert.equal(parse(await late)['reply'], 'Finally.');
    // Settled: answered at once from the last result.
    assert.equal(
      parse(await client.call('get_delegate_result', { delegateId: 'new' }))['reply'],
      'Finally.',
    );
  });

  test('continue: only own delegates, never while a turn runs', async () => {
    const other = await client.call('continue', { delegateId: 'other', prompt: 'x' });
    assert.equal(other.isError, true);
    assert.match(other.content[0]?.text ?? '', /No delegate other of this session/);
    const ok = parse(await client.call('continue', { delegateId: 'd1', prompt: 'More' }));
    assert.equal(ok['reply'], 're: More');
    port.next = new Promise(() => undefined);
    assert.equal(
      parse(await client.call('continue', { delegateId: 'd1', prompt: 'Slow' }))['state'],
      'running',
    );
    const busy = await client.call('continue', { delegateId: 'd1', prompt: 'Again' });
    assert.equal(busy.isError, true);
    assert.match(busy.content[0]?.text ?? '', /still running/);
    assert.deepEqual(
      port.continued.map((c) => c.prompt),
      ['More', 'Slow'],
    );
  });

  test('a delegate started fresh under a new id: running answers and later calls use the new id', async () => {
    // As DelegateSessions does on a fresh start: the turn moves to the new id while it runs.
    port.continue = (id: string, prompt: string) => {
      port.continued.push({ id, prompt });
      port.replacedIds.set(id, 'd1b');
      port.byCaller.set('s1', [summary({ id: 'd1b', turnState: 'running' })]);
      return new Promise<DelegateTurnResult>(() => undefined);
    };
    const first = parse(await client.call('continue', { delegateId: 'd1', prompt: 'Go' }));
    assert.equal(first['state'], 'running');
    assert.equal(first['delegateId'], 'd1b', 'the id it has now');
    port.results.set('d1b', done('d1b', { reply: 'Moved.' }));
    const byOld = parse(await client.call('get_delegate_result', { delegateId: 'd1' }));
    assert.equal(byOld['reply'], 'Moved.', 'the old id still finds it');
  });

  test('get_delegate_result after a reload; end_delegate ends only own delegates', async () => {
    const interrupted = parse(await client.call('get_delegate_result', { delegateId: 'd2' }));
    assert.equal(interrupted['state'], 'interrupted');
    assert.match(String(interrupted['message']), /reload interrupted/);
    const other = await client.call('end_delegate', { delegateId: 'other' });
    assert.equal(other.isError, true);
    assert.equal(parse(await client.call('end_delegate', { delegateId: 'd1' }))['ok'], true);
    assert.deepEqual(port.ended, ['d1']);
  });
});

suite('built-in MCP (#29): the delegation group on the host', function () {
  this.timeout(20_000);

  test('read at every request; never for a delegate (depth 1)', async () => {
    const loopback = new LoopbackMcpServer(new MemoryLogger());
    const groups = { ideContext: false, uiControl: false, configuration: false, delegation: true };
    const factories: Parameters<LoopbackMcpServer['register']>[0][] = [];
    const register = loopback.register.bind(loopback);
    loopback.register = async (factory) => {
      factories.push(factory);
      return register(factory);
    };
    const connection = {
      capabilities: { mcp: { stdio: true, http: true, sse: false, acp: false } },
      registerMcpServer: () => undefined,
      onDisconnected: () => ({ dispose: () => undefined }),
      isConnected: true,
    } as unknown as McpConnection;
    const host = new BuiltinMcpHost({
      groups: () => groups,
      source: noIde,
      delegation: () => new FakePort(),
      loopback,
      bridge: { command: 'node', args: [], env: {} },
      version: '0',
      logger: new MemoryLogger(),
    });
    const roots = { cwd: '/w', additionalDirectories: [] };
    assert.ok(await host.attach(connection, roots, { caller: () => 's1', delegate: false }));
    const client = await connect(loopback, factories.at(-1)!);
    assert.deepEqual(await client.tools(), DELEGATION_TOOLS);
    groups.delegation = false;
    groups.ideContext = true;
    assert.equal(
      (await client.tools()).includes('delegate'),
      false,
      'turned off at the next request',
    );
    await client.close();

    groups.delegation = true;
    groups.ideContext = false;
    assert.equal(
      await host.attach(connection, roots, { caller: () => 'd1', delegate: true }),
      undefined,
      'a delegate with only the delegation group on gets no server',
    );
    groups.ideContext = true;
    assert.ok(await host.attach(connection, roots, { caller: () => 'd1', delegate: true }));
    const delegateClient = await connect(loopback, factories.at(-1)!);
    assert.equal((await delegateClient.tools()).includes('delegate'), false);
    await delegateClient.close();
    await loopback.dispose();
  });
});
