/**
 * #252: Antigravity's account quota from `agy usage --json` (agy ≥ 1.5.29; its ACP server does not advertise the ACP
 * `quota` capability). Pure: turns the command's output into a quota snapshot.
 *
 * Output (checked 2026-12-15, agy 1.5.29):
 * `{"status":"SUCCESS","command":{"name":"usage","data":{"description":"…","groups":[{"name":"Gemini Models",
 * "description":"Models within this group: …","buckets":[{"id":"gemini-5h","name":"Five Hour Limit Remaining",
 * "window":"5h","remaining_fraction":0.96,"reset_time":"2026-12-16T01:24:32Z"}]}]}}}`. A bucket may lack
 * `remaining_fraction` (no data) or `reset_time`, or carry a count (`remaining_amount`); a group may have no buckets
 * (informational groups on shared-pool Workspace plans).
 */
import { type QuotaMeterInfo, type QuotaPoolInfo, type QuotaSnapshot } from '../acp/types';
import { type Logger } from '../util/logger';

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

const NAMED_WINDOWS: Readonly<Record<string, string>> = {
  hourly: 'PT1H',
  daily: 'P1D',
  weekly: 'P7D',
  monthly: 'P1M',
};

/** agy's window (`5h`, `weekly`) as an ISO 8601 duration; undefined for one it does not know. */
export function agyWindow(window: string | undefined): string | undefined {
  if (!window) return undefined;
  const named = NAMED_WINDOWS[window.toLowerCase()];
  if (named) return named;
  const m = /^(\d+)\s*(m|h|d|w)$/i.exec(window.trim());
  if (!m) return undefined;
  const n = m[1] ?? '';
  switch ((m[2] ?? '').toLowerCase()) {
    case 'm':
      return `PT${n}M`;
    case 'h':
      return `PT${n}H`;
    case 'd':
      return `P${n}D`;
    default:
      return `P${n}W`;
  }
}

/**
 * Used percent from the remaining fraction, rounded to 6 decimals: `(1 − 0.97) × 100` is `3.0000000000000027` in
 * floating point, which the panel's rounded-down "percent left" would show as 96% instead of 97%.
 */
export function usedPercentFrom(remainingFraction: number): number {
  return Math.round((1 - remainingFraction) * 100 * 1e6) / 1e6;
}

/** A pool id from the group name (`Gemini Models` → `gemini-models`), unique within the snapshot. */
function poolIdFor(name: string, taken: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'group';
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  taken.add(id);
  return id;
}

/**
 * The quota snapshot in `agy usage --json` output. Never throws: output that is not the expected JSON is a malformed
 * snapshot (it never clears what is shown); buckets without an id are dropped with a log line, groups without buckets
 * are left out (nothing to measure), and wrongly typed values read as unreported. The usage percent comes from
 * `remaining_fraction` only; without one the meter has no percent and is not shown (#186).
 */
export function parseAgyUsage(
  output: string,
  logger: Pick<Logger, 'warn' | 'debug'>,
  now = Date.now(),
): QuotaSnapshot {
  const malformed = (why: string): QuotaSnapshot => {
    logger.warn(`Antigravity quota: ${why}; ignoring it`);
    return { pools: [], receivedAt: now, malformed: true };
  };
  let raw: unknown;
  try {
    raw = JSON.parse(output.trim());
  } catch {
    return malformed('`agy usage --json` did not print JSON');
  }
  const top = record(raw);
  const status = str(top?.['status']);
  if (status && status !== 'SUCCESS') return malformed(`\`agy usage\` reported status ${status}`);
  const groups = record(record(top?.['command'])?.['data'])?.['groups'];
  if (!Array.isArray(groups)) return malformed('no quota groups in the `agy usage` output');

  const taken = new Set<string>();
  const pools: QuotaPoolInfo[] = [];
  for (const g of groups as unknown[]) {
    const group = record(g);
    const name = str(group?.['name']);
    if (!group || !name) {
      logger.warn('Antigravity quota: ignoring a group without a name');
      continue;
    }
    const meters: QuotaMeterInfo[] = [];
    for (const b of Array.isArray(group['buckets']) ? (group['buckets'] as unknown[]) : []) {
      const bucket = record(b);
      const meterId = str(bucket?.['id']);
      if (!bucket || !meterId) {
        logger.warn(`Antigravity quota: ignoring a bucket without an id in "${name}"`);
        continue;
      }
      const fraction = num(bucket['remaining_fraction']);
      const rawWindow = str(bucket['window']);
      const window = agyWindow(rawWindow);
      if (rawWindow && !window) logger.debug(`Antigravity quota: unknown window "${rawWindow}"`);
      meters.push({
        meterId,
        label: str(bucket['name']),
        usedPercent: fraction === undefined ? undefined : usedPercentFrom(fraction),
        remaining: num(bucket['remaining_amount']),
        window,
        resetsAt: str(bucket['reset_time']),
      });
    }
    if (!meters.length) continue;
    pools.push({
      poolId: poolIdFor(name, taken),
      label: name,
      hint: str(group['description']),
      meters,
    });
  }
  return { pools, receivedAt: now };
}
