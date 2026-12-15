import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyWindow, parseAgyUsage, usedPercentFrom } from '../../src/harness/agyUsage';
import { remainingPercent } from '../../src/chat/webview/quotaFormat';
import { type QuotaCommand, runQuotaCommand } from '../../src/harness/quotaCommand';
import {
  QUOTA_COMMAND_MIN_GAP_MS,
  QuotaCommands,
  type QuotaCommandHarness,
} from '../../src/model/QuotaCommands';
import { QuotaTracker } from '../../src/model/QuotaTracker';
import { SessionStore } from '../../src/model/SessionStore';
import { type SessionRecord } from '../../src/model/types';
import { quotaHarnessView } from '../../src/views/quotaPresentation';
import { MemoryLogger } from '../support/fakes';

const NOW = Date.parse('2026-12-15T12:00:00Z');

/** `agy usage --json` from agy 1.5.29 (2026-12-15), shortened. */
const SAMPLE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t69%\t2026-12-16T12:16:58Z\n',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.6909522414207458,
              reset_time: '2026-12-16T12:16:58Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.97,
              reset_time: '2026-12-16T01:24:32Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

suite('#252 Antigravity quota (agy usage --json)', () => {
  test('groups become pools with the description as hover text; buckets become meters', () => {
    const log = new MemoryLogger();
    const snap = parseAgyUsage(SAMPLE, log, NOW);
    assert.equal(snap.malformed, undefined);
    assert.equal(snap.receivedAt, NOW);
    assert.deepEqual(
      snap.pools.map((p) => [p.poolId, p.label, p.hint, p.description]),
      [
        [
          'gemini-models',
          'Gemini Models',
          'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          undefined,
        ],
        [
          'claude-and-gpt-models',
          'Claude and GPT models',
          'Models within this group: Claude Opus 5.5',
          undefined,
        ],
      ],
    );
    const [weekly, fiveHour] = snap.pools[0]?.meters ?? [];
    assert.deepEqual(weekly, {
      meterId: 'gemini-weekly',
      label: 'Weekly Limit Remaining',
      usedPercent: 30.904776,
      remaining: undefined,
      window: 'P7D',
      resetsAt: '2026-12-16T12:16:58Z',
    });
    assert.equal(fiveHour?.window, 'PT5H');
    // Float noise is rounded away: 0.97 left is 97% left, not 96%.
    assert.equal(remainingPercent(fiveHour.usedPercent!), 97);
    const thirdParty = snap.pools[1]?.meters[0];
    assert.equal(thirdParty?.usedPercent, 0);
    assert.equal(thirdParty.resetsAt, undefined);
    assert.deepEqual(
      log.lines.filter((l) => l.startsWith('warn')),
      [],
    );
  });

  test('missing fraction, counts, informational groups and bad buckets', () => {
    const log = new MemoryLogger();
    const snap = parseAgyUsage(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              { name: 'Shared pool', description: 'Informational only' },
              { name: 'Shared pool', buckets: [] },
              {
                name: 'Credits',
                buckets: [
                  { id: 'count', name: 'Requests', remaining_amount: 12 },
                  {
                    id: 'nodata',
                    name: 'Unknown',
                    remaining_fraction: 'n/a',
                    window: 'fortnightly',
                  },
                  { name: 'no id', remaining_fraction: 0.5 },
                  null,
                ],
              },
              { description: 'no name', buckets: [{ id: 'x', remaining_fraction: 0.5 }] },
            ],
          },
        },
      }),
      log,
      NOW,
    );
    assert.equal(snap.malformed, undefined);
    assert.equal(snap.pools.length, 1);
    assert.deepEqual(
      snap.pools[0]?.meters.map((m) => [m.meterId, m.usedPercent, m.remaining, m.window]),
      [
        ['count', undefined, 12, undefined],
        ['nodata', undefined, undefined, undefined],
      ],
    );
    assert.equal(log.lines.filter((l) => l.startsWith('warn')).length, 3);
  });

  test('pool ids stay unique when group names collide', () => {
    const bucket = { id: 'b', remaining_fraction: 0.5 };
    const snap = parseAgyUsage(
      JSON.stringify({
        command: {
          data: {
            groups: [
              { name: 'A B', buckets: [bucket] },
              { name: 'a-b', buckets: [bucket] },
            ],
          },
        },
      }),
      new MemoryLogger(),
      NOW,
    );
    assert.deepEqual(
      snap.pools.map((p) => p.poolId),
      ['a-b', 'a-b-2'],
    );
  });

  test('only informational groups: an empty snapshot, not a malformed one', () => {
    const snap = parseAgyUsage(
      JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Workspace' }] } } }),
      new MemoryLogger(),
      NOW,
    );
    assert.deepEqual(snap, { pools: [], receivedAt: NOW });
  });

  test('output that is not the expected JSON is malformed and logged', () => {
    for (const output of [
      '',
      'Gemini Models\tWeekly Limit Remaining\t68%',
      '[]',
      JSON.stringify({ status: 'ERROR', command: { data: { groups: [] } } }),
      JSON.stringify({ status: 'SUCCESS', command: { data: {} } }),
    ]) {
      const log = new MemoryLogger();
      const snap = parseAgyUsage(output, log, NOW);
      assert.deepEqual(snap, { pools: [], receivedAt: NOW, malformed: true }, output);
      assert.equal(log.lines.filter((l) => l.startsWith('warn')).length, 1, output);
    }
  });

  test('windows', () => {
    assert.equal(agyWindow('5h'), 'PT5H');
    assert.equal(agyWindow('weekly'), 'P7D');
    assert.equal(agyWindow('Daily'), 'P1D');
    assert.equal(agyWindow('30m'), 'PT30M');
    assert.equal(agyWindow('7d'), 'P7D');
    assert.equal(agyWindow('2w'), 'P2W');
    assert.equal(agyWindow('fortnightly'), undefined);
    assert.equal(agyWindow(undefined), undefined);
    assert.equal(usedPercentFrom(0.97), 3);
    assert.equal(usedPercentFrom(1), 0);
    assert.equal(usedPercentFrom(0), 100);
  });
});

suite('#252 quota commands (QuotaCommands, QuotaTracker)', () => {
  const CMD: QuotaCommand = {
    command: '/bin/agy',
    args: ['usage', '--json'],
    parser: 'antigravity',
  };
  const OUTPUT = (fraction: number) =>
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini',
              buckets: [{ id: 'g5', name: '5h', window: '5h', remaining_fraction: fraction }],
            },
          ],
        },
      },
    });

  function record(id: string, harnessId: string): SessionRecord {
    return {
      id,
      harnessId,
      cwd: `/work/${id}`,
      additionalDirectories: [],
      archived: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    };
  }

  function setup(opts: { trusted?: boolean; testMode?: boolean } = {}) {
    let clock = NOW;
    let tick = 0;
    const store = new SessionStore({
      logger: new MemoryLogger(),
      debounceMs: 0,
      // Every turn end gets its own time.
      now: () => new Date(NOW + ++tick * 1000),
    });
    const harnesses: QuotaCommandHarness[] = [
      { id: 'antigravity', displayName: 'Antigravity', quotaCommand: CMD },
      { id: 'claude', displayName: 'Claude' },
    ];
    const tracker = new QuotaTracker(store, (id) =>
      harnesses.some((h) => h.id === id && !h.disabled),
    );
    const runs: QuotaCommand[] = [];
    let output = OUTPUT(0.75);
    let fail: Error | undefined;
    let release: (() => void) | undefined;
    let hold = false;
    const timers: { fn: () => void; ms: number }[] = [];
    const log = new MemoryLogger();
    const commands = new QuotaCommands({
      store,
      harnesses: () => harnesses,
      trusted: () => opts.trusted ?? true,
      run: async (cmd) => {
        runs.push(cmd);
        if (hold) await new Promise<void>((r) => (release = r));
        if (fail) throw fail;
        return output;
      },
      publish: (id, snap) => {
        tracker.setHarnessSnapshot(id, snap);
      },
      log,
      now: () => clock,
      testMode: opts.testMode,
      setTimer: (fn, ms) => {
        const t = { fn, ms };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        const i = timers.indexOf(t as (typeof timers)[number]);
        if (i >= 0) timers.splice(i, 1);
      },
    });
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    return {
      store,
      harnesses,
      tracker,
      commands,
      runs,
      timers,
      log,
      flush,
      advance: (ms: number) => (clock += ms),
      setOutput: (o: string) => (output = o),
      setFail: (e: Error | undefined) => (fail = e),
      hold: (on: boolean) => (hold = on),
      release: () => release?.(),
      left: () =>
        tracker
          .entries()
          .map((e) => [e.harnessId, e.snapshot.pools[0]?.meters[0]?.usedPercent, e.connected]),
    };
  }

  test('runs once when the command becomes known; greyed out until a session connects', async () => {
    const t = setup();
    await t.flush();
    assert.equal(t.runs.length, 1, 'startup run');
    assert.deepEqual(t.left(), [['antigravity', 25, false]]);
    assert.deepEqual(t.commands.harnessIds(), ['antigravity']);
    // Any connected session of the harness counts (agy sessions do not advertise ACP quota).
    t.store.addSession(record('s', 'antigravity'), { connected: true });
    t.store.flush();
    assert.deepEqual(t.left(), [['antigravity', 25, true]]);
    t.commands.harnessesChanged();
    await t.flush();
    assert.equal(t.runs.length, 1, 'the same command does not run again on a registry change');
    t.tracker.dispose();
    t.commands.dispose();
  });

  test('after each turn, with a minimum gap and one trailing run; Refresh skips the gap', async () => {
    const t = setup();
    await t.flush();
    t.store.addSession(record('s', 'antigravity'), { connected: true });
    t.store.recordTurnEnd('s', 'end_turn');
    t.store.flush();
    await t.flush();
    assert.equal(t.runs.length, 1, 'within the gap: no run now');
    assert.equal(t.timers.length, 1, 'a trailing run is scheduled');
    assert.equal(t.timers[0]?.ms, QUOTA_COMMAND_MIN_GAP_MS);
    t.store.recordTurnEnd('s', 'end_turn');
    t.store.flush();
    await t.flush();
    assert.equal(t.timers.length, 1, 'still one trailing run');
    t.advance(QUOTA_COMMAND_MIN_GAP_MS);
    t.setOutput(OUTPUT(0.5));
    t.timers.shift()?.fn();
    await t.flush();
    assert.equal(t.runs.length, 2);
    assert.deepEqual(t.left(), [['antigravity', 50, true]]);

    t.advance(QUOTA_COMMAND_MIN_GAP_MS + 1);
    t.store.recordTurnEnd('s', 'end_turn');
    t.store.flush();
    await t.flush();
    assert.equal(t.runs.length, 3, 'after the gap a turn runs it at once');

    assert.equal(await t.commands.refresh('antigravity', true), true, 'Refresh skips the gap');
    assert.equal(t.runs.length, 4);
    t.tracker.dispose();
    t.commands.dispose();
  });

  test('no overlapping runs; failures and malformed output keep the last snapshot', async () => {
    const t = setup();
    await t.flush();
    t.hold(true);
    const a = t.commands.refresh('antigravity', true);
    const b = t.commands.refresh('antigravity', true);
    t.release();
    assert.equal(await a, true);
    assert.equal(await b, true);
    assert.equal(t.runs.length, 2, 'the second Refresh joined the running one');
    t.hold(false);

    t.setFail(new Error('exited with code 1: not signed in'));
    assert.equal(await t.commands.refresh('antigravity', true), false);
    assert.ok(
      t.log.lines.some((l) =>
        l.includes('warn Antigravity quota: the quota command failed: exited with code 1'),
      ),
    );
    t.setFail(undefined);
    t.setOutput('not json');
    assert.equal(await t.commands.refresh('antigravity', true), false);
    assert.deepEqual(t.left(), [['antigravity', 25, false]], 'the last snapshot is kept');

    t.setOutput(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [] } } }));
    assert.equal(await t.commands.refresh('antigravity', true), true);
    await t.flush();
    assert.deepEqual(t.left(), [], 'an empty report removes the entry');
    t.tracker.dispose();
    t.commands.dispose();
  });

  test('ACP wins; not run when untrusted, disabled, without a command or in test mode', async () => {
    const t = setup();
    await t.flush();
    const s = t.store.addSession(record('s', 'antigravity'), { connected: true });
    s.capabilities = { close: true, delete: false, quota: true };
    assert.deepEqual(t.commands.harnessIds(), []);
    assert.equal(await t.commands.refresh('antigravity', true), false);
    assert.equal(t.runs.length, 1);
    assert.equal(await t.commands.refresh('claude', true), false, 'no command');
    t.harnesses[0]!.disabled = true;
    t.commands.harnessesChanged();
    t.store.setConnected('s', false);
    assert.equal(await t.commands.refresh('antigravity', true), false, 'disabled');
    t.tracker.dispose();
    t.commands.dispose();

    const untrusted = setup({ trusted: false });
    await untrusted.flush();
    assert.equal(untrusted.runs.length, 0);
    untrusted.tracker.dispose();
    untrusted.commands.dispose();

    const tests = setup({ testMode: true });
    await tests.flush();
    assert.equal(tests.runs.length, 0, 'off in test mode');
    assert.deepEqual(tests.commands.harnessIds(), []);
    tests.commands.setEnabledForTests(true);
    await tests.flush();
    assert.equal(tests.runs.length, 1, 'a test turned it on');
    tests.tracker.dispose();
    tests.commands.dispose();
  });

  test('the Quota panel model carries the group description as the pool hint', () => {
    const snap = parseAgyUsage(OUTPUT(0.5), new MemoryLogger(), NOW);
    const view = quotaHarnessView(
      { harnessId: 'antigravity', snapshot: snap, connected: true },
      { name: 'Antigravity', codicon: 'rocket' },
    );
    assert.equal(view.pools[0]?.hint, 'Models within this group: Gemini');
    assert.equal(view.pools[0].note, undefined, 'not shown inline');
  });
});

suite('#252 runQuotaCommand', () => {
  let dir: string;
  const script = async (name: string, body: string): Promise<QuotaCommand> => {
    const file = path.join(dir, name);
    await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return { command: file, args: ['usage', '--json'], parser: 'antigravity' };
  };

  suiteSetup(async function () {
    if (process.platform === 'win32') this.skip();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-quota-cmd-'));
  });
  suiteTeardown(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  test('standard output, with the arguments', async () => {
    const cmd = await script('ok', 'echo "$1 $2"');
    assert.equal(await runQuotaCommand(cmd), 'usage --json\n');
  });

  test('a non-zero exit, a timeout and a missing command reject with a short reason', async () => {
    const failing = await script('fail', 'echo "not signed in" >&2; exit 3');
    await assert.rejects(runQuotaCommand(failing), /^Error: exited with code 3: not signed in$/);
    const slow = await script('slow', 'sleep 5');
    await assert.rejects(runQuotaCommand(slow, 200), /timed out after 0 s/);
    await assert.rejects(
      runQuotaCommand({ command: path.join(dir, 'missing'), args: [], parser: 'antigravity' }),
      /ENOENT/,
    );
  });
});
