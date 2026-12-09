import assert from 'node:assert/strict';
import { toQuotaSnapshot } from '../../src/acp/protocol/driver';
import { SessionStore } from '../../src/model/SessionStore';
import { type QuotaSnapshot, type SessionRecord } from '../../src/model/types';
import {
  fieldRows,
  formatMeter,
  formatQuotaWindow,
  formatResetIn,
  meterSeverity,
  quotaRows,
  quotaSummary,
} from '../../src/views/sessionPresentation';
import { MemoryLogger } from '../support/fakes';

const NOW = Date.parse('2026-12-08T12:00:00Z');

function snapshot(pools: QuotaSnapshot['pools']): QuotaSnapshot {
  return { pools, receivedAt: NOW };
}

function record(id: string): SessionRecord {
  return {
    id,
    harnessId: 'mock',
    cwd: `/work/${id}`,
    additionalDirectories: [],
    pinned: false,
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  };
}

suite('Account quota (#51)', () => {
  test('toQuotaSnapshot: drops entries without ids, reads wrong types as unreported, never throws', () => {
    const logger = new MemoryLogger();
    const q = toQuotaSnapshot(
      {
        pools: [
          {
            poolId: 'plan',
            label: 'Plan',
            state: '_paused',
            meters: [
              { meterId: 'a', usedPercent: '42', used: 3, unit: 7, status: '_soft' },
              { label: 'no id' },
              null,
            ],
          },
          { label: 'pool without id', meters: [] },
          { poolId: 'bare' },
        ],
      },
      logger,
      NOW,
    );
    assert.deepEqual(q, {
      receivedAt: NOW,
      pools: [
        {
          poolId: 'plan',
          label: 'Plan',
          description: undefined,
          state: '_paused',
          meters: [
            {
              meterId: 'a',
              label: undefined,
              usedPercent: undefined,
              used: 3,
              limit: undefined,
              remaining: undefined,
              unit: undefined,
              window: undefined,
              resetsAt: undefined,
              status: '_soft',
            },
          ],
        },
        { poolId: 'bare', label: undefined, description: undefined, state: undefined, meters: [] },
      ],
    });
    assert.equal(logger.lines.filter((l) => l.includes('without a')).length, 3);
    assert.deepEqual(toQuotaSnapshot(undefined, logger, NOW), { pools: [], receivedAt: NOW });
    assert.deepEqual(toQuotaSnapshot({ pools: 'x' }, logger, NOW).pools, []);
  });

  test('meterSeverity: reported status wins, unknown status is neutral, else derived from usedPercent', () => {
    const ok = { poolId: 'p', state: 'available', meters: [] };
    assert.equal(meterSeverity(ok, { meterId: 'm', status: 'exceeded' }), 2);
    assert.equal(meterSeverity(ok, { meterId: 'm', status: 'warning' }), 1);
    assert.equal(meterSeverity(ok, { meterId: 'm', status: 'ok', usedPercent: 99 }), 0);
    assert.equal(meterSeverity(ok, { meterId: 'm', status: '_soft', usedPercent: 120 }), 0);
    assert.equal(meterSeverity(ok, { meterId: 'm', usedPercent: 79 }), 0);
    assert.equal(meterSeverity(ok, { meterId: 'm', usedPercent: 80 }), 1);
    assert.equal(meterSeverity(ok, { meterId: 'm', usedPercent: 100 }), 2);
    assert.equal(meterSeverity(ok, { meterId: 'm' }), 0);
    // Pool state: exhausted, unavailable and unknown values (treated as unavailable) are severe.
    for (const state of ['exhausted', 'unavailable', '_paused'])
      assert.equal(
        meterSeverity({ poolId: 'p', state, meters: [] }, { meterId: 'm', status: 'ok' }),
        2,
      );
    assert.equal(meterSeverity({ poolId: 'p', meters: [] }), 0, 'unknown state: not judged');
  });

  test('formatting: windows, reset times and reported values only (never 0 for unreported)', () => {
    assert.equal(formatQuotaWindow('PT5H'), '5 hours');
    assert.equal(formatQuotaWindow('P7D'), '7 days');
    assert.equal(formatQuotaWindow('P1M'), '1 month');
    assert.equal(formatQuotaWindow('PT30M'), '30 minutes');
    assert.equal(formatQuotaWindow('P1DT2H'), 'P1DT2H', 'compound durations as sent');
    assert.equal(formatQuotaWindow('weird'), 'weird');

    assert.equal(formatResetIn('2026-12-08T12:42:00Z', NOW), 'in 42m');
    assert.equal(formatResetIn('2026-12-08T17:00:00Z', NOW), 'in 5h');
    assert.equal(formatResetIn('2026-12-15T12:00:00Z', NOW), 'in 7d');
    assert.equal(formatResetIn('2026-12-08T11:00:00Z', NOW), 'passed');
    assert.equal(formatResetIn('not a date', NOW), undefined);

    assert.equal(formatMeter({ meterId: 'm' }, 'en-US', NOW), '—');
    assert.equal(formatMeter({ meterId: 'm', usedPercent: 41.6 }, 'en-US', NOW), '42%');
    assert.equal(
      formatMeter(
        {
          meterId: 'm',
          usedPercent: 25,
          used: 12.5,
          limit: 50,
          unit: 'USD',
          resetsAt: '2026-12-08T14:00:00Z',
        },
        'en-US',
        NOW,
      ),
      '25% · $12.50 / $50.00 · resets in 2h',
    );
    assert.equal(
      formatMeter({ meterId: 'm', remaining: 1200, unit: 'credits' }, 'en-US', NOW),
      '1,200 credits left',
    );
    assert.equal(formatMeter({ meterId: 'm', used: 3 }, 'en-US', NOW), '3 used');
    assert.equal(
      formatMeter(
        { meterId: 'm', usedPercent: 100, resetsAt: '2026-12-08T11:00:00Z' },
        'en-US',
        NOW,
      ),
      '100% · reset time passed',
    );
  });

  test('quotaRows and the summary: one row per meter, pool label only with several pools, worst first', () => {
    const single = snapshot([
      {
        poolId: 'plan',
        label: 'Plan usage',
        state: 'available',
        meters: [
          { meterId: '5h', label: '5-hour limit', usedPercent: 42 },
          { meterId: 'weekly', window: 'P7D', usedPercent: 85 },
        ],
      },
    ]);
    const rows = quotaRows(single, 'en-US', NOW);
    assert.deepEqual(
      rows.map((r) => [r.key, r.label, r.description, r.severity, r.icon]),
      [
        ['plan/5h', '5-hour limit', '42%', 0, 'dashboard'],
        ['plan/weekly', '7 days', '85%', 1, 'warning'],
      ],
    );
    assert.equal(quotaSummary(rows), '7 days 85%', 'the most constrained meter');

    const multi = snapshot([
      {
        poolId: 'plan',
        label: 'Plan usage',
        state: 'available',
        meters: [{ meterId: '5h', usedPercent: 99, status: 'ok' }],
      },
      {
        poolId: 'extra',
        label: 'Extra usage',
        state: '_paused',
        description: 'Turned off',
        meters: [],
      },
      { poolId: 'credits', meters: [{ meterId: 'bal', remaining: 5, unit: 'credits' }] },
    ]);
    const multiRows = quotaRows(multi, 'en-US', NOW);
    assert.deepEqual(
      multiRows.map((r) => [r.key, r.label, r.description, r.severity]),
      [
        ['plan/5h', 'Plan usage · 5h', '99%', 0],
        ['extra', 'Extra usage', 'unavailable (_paused)', 2],
        ['credits/bal', 'credits · bal', '5 credits left', 0],
      ],
    );
    assert.equal(
      quotaSummary(multiRows),
      'Extra usage unavailable (_paused)',
      'severity before percent',
    );
    assert.match(multiRows[1]?.tooltip ?? '', /Turned off/);
    assert.equal(quotaSummary([]), '—');
  });

  test('SessionStore.setQuota: on the root, full replacement, fires quota; Account Limits row after Context', async () => {
    const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 0 });
    const root = store.addSession(record('root'), { connected: true });
    const keys: string[] = [];
    store.onDidChangeSession((c) => keys.push(...c.keys));

    assert.ok(!fieldRows(root, 'en-US').some((r) => r.field === 'limits'), 'hidden until reported');
    store.setQuota('root', snapshot([]));
    assert.ok(
      !fieldRows(root, 'en-US').some((r) => r.field === 'limits'),
      'hidden for an empty snapshot',
    );

    store.setQuota(
      'root',
      snapshot([
        { poolId: 'plan', meters: [{ meterId: '5h', label: '5-hour limit', usedPercent: 42 }] },
      ]),
    );
    store.flush();
    await store.settled();
    assert.ok(keys.includes('quota'));
    const row = fieldRows(root, 'en-US').find((r) => r.field === 'limits');
    assert.ok(row);
    assert.equal(row.label, 'Account Limits');
    assert.equal(row.description, '5-hour limit 42%');
    assert.equal(row.contextValue, 'soliscodeAiCoder.field.limits');

    store.setQuota('root', undefined);
    assert.equal(store.getSession('root')?.quota, undefined);
    store.setQuota('missing', snapshot([]));
  });
});
