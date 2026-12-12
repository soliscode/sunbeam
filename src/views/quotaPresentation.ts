/**
 * Account quota (#183, RFD "Quotas and Limits"): what the Quota panel and the status bar items show for each
 * harness. Pure: the panel adds the icon URIs, the status bar the VS Code items.
 */
import {
  formatCountdown,
  meterTags,
  remainingPercent,
  resetPassed,
  usedPercentOf,
} from '../chat/webview/quotaFormat';
import {
  type QuotaHarnessView,
  type QuotaMeterView,
  type QuotaPoolView,
  type QuotaSeverity,
} from '../chat/webview/quotaProtocol';
import { type HarnessQuota } from '../model/QuotaTracker';
import { type QuotaMeterInfo, type QuotaPoolInfo } from '../model/types';
import { formatCost } from './sessionPresentation';
import { escapeIcons } from './sessionSearch';

/** Share of a limit (in percent) from which a meter without a reported status counts as a warning. */
const QUOTA_WARNING_PERCENT = 80;

/** Pool state with the RFD rule applied: an unknown value counts as `unavailable`. */
function poolState(pool: QuotaPoolInfo): 'available' | 'exhausted' | 'unavailable' | undefined {
  const s = pool.state;
  if (s === undefined) return undefined;
  return s === 'available' || s === 'exhausted' ? s : 'unavailable';
}

/**
 * A meter's severity. A reported status wins (an unknown one is neutral); without one it is worked out from the
 * used percent (reported or calculated), as the RFD allows. A pool that cannot be used makes all its meters severe.
 */
export function meterSeverity(pool: QuotaPoolInfo, meter?: QuotaMeterInfo): QuotaSeverity {
  const state = poolState(pool);
  if (state === 'exhausted' || state === 'unavailable') return 2;
  if (!meter) return 0;
  switch (meter.status) {
    case 'exceeded':
      return 2;
    case 'warning':
      return 1;
    case undefined: {
      const used = usedPercentOf(meter);
      if (used === undefined) return 0;
      return used >= 100 ? 2 : used >= QUOTA_WARNING_PERCENT ? 1 : 0;
    }
    default:
      return 0;
  }
}

/** An amount in a meter's unit: money for ISO 4217 codes, otherwise `<n> <unit>` (or the bare number). */
function formatQuotaAmount(value: number, unit: string | undefined, locale?: string): string {
  if (unit && /^[A-Z]{3}$/.test(unit)) return formatCost({ amount: value, currency: unit }, locale);
  const n = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
  return unit ? `${n} ${unit}` : n;
}

/** `PT5H` → `5 hours`, `P7D` → `7 days`, `P1M` → `1 month`; other durations are shown as sent. */
export function formatQuotaWindow(window: string): string {
  const m = /^P(?:(\d+)(Y|M|W|D))?(?:T(?:(\d+)([HMS]))?)?$/.exec(window);
  const [, dn, du, tn, tu] = m ?? [];
  const n = dn ?? tn;
  const u = du ?? tu;
  if (!m || !n || !u || (dn && tn)) return window;
  const names: Record<string, string> = du
    ? { Y: 'year', M: 'month', W: 'week', D: 'day' }
    : { H: 'hour', M: 'minute', S: 'second' };
  const name = names[u] ?? u;
  return `${n} ${name}${n === '1' ? '' : 's'}`;
}

function meterName(meter: QuotaMeterInfo): string {
  return meter.label ?? (meter.window ? formatQuotaWindow(meter.window) : meter.meterId);
}

function poolStateText(pool: QuotaPoolInfo): string | undefined {
  const state = poolState(pool);
  if (!state || state === 'available') return undefined;
  return pool.state === state ? state : `${state} (${pool.state ?? ''})`;
}

/** The amount shown for a meter without a percent: what is left, else what was used. */
function meterAmount(meter: QuotaMeterInfo, locale?: string): QuotaMeterView['amount'] {
  if (meter.remaining !== undefined)
    return { value: formatQuotaAmount(meter.remaining, meter.unit, locale), kind: 'left' };
  if (meter.used !== undefined)
    return { value: formatQuotaAmount(meter.used, meter.unit, locale), kind: 'used' };
  return undefined;
}

function meterTooltip(
  pool: QuotaPoolInfo,
  meter: QuotaMeterInfo,
  used: number | undefined,
  locale?: string,
): string {
  const reported = (label: string, v: string | undefined) =>
    v === undefined ? [] : [`${label}: ${v}`];
  const amount = (v: number | undefined) =>
    v === undefined ? undefined : formatQuotaAmount(v, meter.unit, locale);
  const resetAt = meter.resetsAt ? Date.parse(meter.resetsAt) : NaN;
  const calculated = meter.usedPercent === undefined && used !== undefined;
  return [
    `${pool.label ?? pool.poolId} · ${meterName(meter)}`,
    ...reported(
      'Left',
      used === undefined
        ? undefined
        : `${remainingPercent(used)}%${calculated ? ' (from the limit)' : ''}`,
    ),
    ...reported('Used amount', amount(meter.used)),
    ...reported('Limit', amount(meter.limit)),
    ...reported('Remaining', amount(meter.remaining)),
    ...reported('Window', meter.window ? formatQuotaWindow(meter.window) : undefined),
    ...reported(
      'Resets',
      Number.isNaN(resetAt) ? meter.resetsAt : new Date(resetAt).toLocaleString(locale),
    ),
    ...reported('Status', meter.status),
  ].join('\n');
}

/** Pools and meters of a snapshot, in the agent's order. */
function quotaPools(entry: HarnessQuota, locale?: string): QuotaPoolView[] {
  return entry.snapshot.pools.map((pool): QuotaPoolView => {
    const stateText = poolStateText(pool);
    const note = [stateText, pool.description].filter(Boolean).join(' · ') || undefined;
    const meters = pool.meters.map((meter): QuotaMeterView => {
      const used = usedPercentOf(meter);
      return {
        key: `${pool.poolId}/${meter.meterId}`,
        label: meterName(meter),
        ...(used !== undefined ? { usedPercent: used } : { amount: meterAmount(meter, locale) }),
        ...(meter.resetsAt ? { resetsAt: meter.resetsAt } : {}),
        tooltip: meterTooltip(pool, meter, used, locale),
        severity: meterSeverity(pool, meter),
      };
    });
    return {
      poolId: pool.poolId,
      label: pool.label ?? pool.poolId,
      ...(note ? { note } : {}),
      severity: meterSeverity(pool),
      meters,
    };
  });
}

/** The panel's entry for a harness, without its icon image (the panel adds the webview URIs). */
export function quotaHarnessView(
  entry: HarnessQuota,
  harness: { name: string; codicon: string },
  locale?: string,
): QuotaHarnessView {
  return {
    harnessId: entry.harnessId,
    name: harness.name,
    codicon: harness.codicon,
    connected: entry.connected,
    updatedAt: entry.snapshot.receivedAt,
    pools: quotaPools(entry, locale),
  };
}

/** One status bar item (#183): one per meter of a connected harness. */
export interface QuotaStatusEntry {
  /** `<harnessId>/<poolId>/<meterId>`. */
  id: string;
  /** `$(sparkle) 5h 62%`. */
  text: string;
  tooltip: string;
  severity: QuotaSeverity;
}

/**
 * The status bar items of a harness: one per meter, `$(<codicon>) <tag> <left>%`, or the amount for a meter
 * without a percent (`$(hubot) Credits 120 credits`). None while the harness is not connected.
 */
export function quotaStatusEntries(
  entry: HarnessQuota,
  harness: { name: string; codicon: string },
  now: number,
  locale?: string,
): QuotaStatusEntry[] {
  if (!entry.connected) return [];
  const tags = meterTags(entry.snapshot.pools);
  const out: QuotaStatusEntry[] = [];
  for (const pool of quotaPools(entry, locale))
    for (const meter of pool.meters) {
      const tag = tags.get(meter.key) ?? meter.label;
      // Past its reset time the usage is from the window that ended (#183 review).
      const stale = resetPassed(meter.resetsAt, now);
      const amount = meter.amount
        ? `${meter.amount.value}${meter.amount.kind === 'used' ? ' used' : ''}`
        : '—';
      const value = stale
        ? 'reset'
        : meter.usedPercent !== undefined
          ? `${remainingPercent(meter.usedPercent)}%`
          : amount;
      const reset = formatCountdown(meter.resetsAt, now);
      out.push({
        id: `${entry.harnessId}/${meter.key}`,
        // Agent-supplied text must not render as icons.
        text: `$(${harness.codicon}) ${escapeIcons(`${tag} ${value}`)}`,
        tooltip: [
          harness.name,
          meter.tooltip,
          stale ? 'Reset; waiting for new data' : reset ? `Resets in ${reset}` : undefined,
        ]
          .filter((line): line is string => line !== undefined)
          .join('\n'),
        severity: stale ? 0 : meter.severity,
      });
    }
  return out;
}

/** A harness's codicon (#183): its `icon` when that is a codicon ID, else `hubot`. */
export function harnessCodicon(icon: string | undefined): string {
  return icon && /^[a-z0-9-]+$/.test(icon) ? icon : 'hubot';
}
