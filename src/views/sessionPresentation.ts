/**
 * Pure presentation logic for the Sessions Panel (overview §6.1, §6.4): labels, descriptions, status icons,
 * usage/cost formatting, field rows, context values and sorting. No VS Code API here, so it is unit-tested
 * in plain Node; `SessionsTreeProvider` maps these models to `TreeItem`s.
 */
import path from 'node:path';
import {
  getConfig,
  getOtherConfig,
  modelLabel,
  resolvedLabel,
  type ConfigView,
} from '../model/config';
import { type SessionStore } from '../model/SessionStore';
import {
  type ConfigCategory,
  type ConnectionIssue,
  type Cost,
  type SessionLive,
  type SessionNode,
} from '../model/types';

export interface StatusPresentation {
  /** Codicon ID (with `~spin` for active states). */
  icon: string;
  /** Theme color ID. */
  color: string;
  /** The state in words (tooltips, screen readers). */
  label: string;
}

const ERROR_STOP_REASONS = new Set(['error', 'refusal', 'max_tokens', 'max_turn_requests']);

/** Why a session is disconnected, in words (tooltips, chat header); undefined when nothing specific is known. */
export function issueLabel(issue: ConnectionIssue | undefined): string | undefined {
  switch (issue?.kind) {
    case undefined:
    case 'reconnecting':
      return undefined;
    case 'missingFolder':
      return 'working directory missing';
    case 'cannotReconnect':
      return 'the agent cannot resume sessions';
    case 'exited':
      return issue.signal
        ? `agent exited (signal ${issue.signal})`
        : `agent exited (code ${issue.code ?? 'unknown'})`;
    case 'failed':
      return 'reconnect failed';
  }
}

/** Status icon per the §6.4 table. Uses the aggregate state so a parent shows a descendant needing action. */
export function statusOf(store: SessionStore, node: SessionNode): StatusPresentation {
  const root = node.kind === 'session' ? node : store.rootOf(node.id);
  if (node.kind === 'session' && root?.issue?.kind === 'reconnecting') {
    return { icon: 'sync~spin', color: 'charts.blue', label: 'Reconnecting' };
  }
  const aggregate = store.aggregateState(node.id);
  if (aggregate === 'requires_action') {
    const self = node.state === 'requires_action';
    return {
      icon: 'question',
      color: 'charts.yellow',
      label: self ? 'Needs your input' : 'A subagent needs your input',
    };
  }
  // Archiving closes the session, so an archived session is normally disconnected: show it as archived.
  if (node.kind === 'session' && node.record.archived && aggregate !== 'running') {
    return { icon: 'archive', color: 'disabledForeground', label: 'Archived' };
  }
  if (node.state === 'unknown') {
    const why = issueLabel(root?.issue);
    return {
      icon: 'debug-disconnect',
      color: 'disabledForeground',
      label: why ? `Disconnected — ${why}` : 'Disconnected',
    };
  }
  if (node.state === undefined) {
    return { icon: 'ellipsis', color: 'disabledForeground', label: 'No state reported' };
  }
  if (aggregate === 'running') {
    const self = node.state === 'running';
    return {
      icon: 'loading~spin',
      color: 'charts.blue',
      label: self ? 'Running' : 'Idle — a subagent is running',
    };
  }
  if (node.stopReason === 'cancelled') {
    return { icon: 'circle-slash', color: 'descriptionForeground', label: 'Idle — cancelled' };
  }
  if (node.stopReason && ERROR_STOP_REASONS.has(node.stopReason)) {
    return {
      icon: 'error',
      color: 'errorForeground',
      label: `Idle — stopped (${node.stopReason.replace(/_/g, ' ')})`,
    };
  }
  if (store.isUnseen(node.id)) {
    return { icon: 'pass-filled', color: 'charts.green', label: 'Idle — new result' };
  }
  return { icon: 'circle-outline', color: 'descriptionForeground', label: 'Idle' };
}

/**
 * Title fallback chain (§6.1): user rename / title set at creation → agent title (only for sessions created
 * before #34) → basename of the working directory.
 */
export function sessionTitle(session: SessionLive): string {
  return (
    session.record.titleOverride ??
    (session.record.fixedTitle ? undefined : session.title) ??
    (path.basename(session.record.cwd) || session.record.cwd)
  );
}

/** Harness display name (§3.6): `agentInfo.title ?? agentInfo.name`, else the harness definition's name. */
export function harnessName(session: SessionLive, harnessDisplayName: string | undefined): string {
  return (
    session.agentInfo?.title ??
    session.agentInfo?.name ??
    harnessDisplayName ??
    session.record.harnessId
  );
}

/** Row description: `$(pinned)` prefix + `<harness> · <model>`, omitting unknown parts. */
export function sessionDescription(session: SessionLive, harness: string): string {
  const model = modelLabel(session);
  const text = [session.record.archived ? 'archived' : undefined, harness, model]
    .filter((p) => p !== undefined && p !== '')
    .join(' · ');
  return session.record.pinned ? `$(pinned) ${text}` : text;
}

/** Token counts as `53k`, `1.5M`. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '?';
  if (Math.abs(n) >= 1_000_000) return `${trimZero((n / 1_000_000).toFixed(1))}M`;
  if (Math.abs(n) >= 1000) return `${Math.round(n / 1000)}k`;
  return String(Math.round(n));
}

function trimZero(s: string): string {
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

/**
 * Cost in the reported currency. ISO 4217 codes use `Intl.NumberFormat`; other units (e.g. `credits`) are
 * shown as `<amount> <unit>`. Small amounts keep up to 4 decimals (`$0.045`).
 */
export function formatCost(cost: Cost, locale?: string): string {
  const fraction = Math.abs(cost.amount) < 1 ? 4 : 2;
  if (/^[A-Z]{3}$/.test(cost.currency)) {
    try {
      return new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: cost.currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: fraction,
      }).format(cost.amount);
    } catch {
      // Not a currency Intl knows: fall through to the plain form.
    }
  }
  const amount = new Intl.NumberFormat(locale, { maximumFractionDigits: fraction }).format(
    cost.amount,
  );
  return `${amount} ${cost.currency}`;
}

/** `53k / 200k (27%) · $0.045`; unknown cost shows `—`, never `$0`. */
export function formatUsage(
  usage: { used: number; size: number; cost?: Cost | undefined },
  locale?: string,
): string {
  const pct = usage.size > 0 ? ` (${Math.round((usage.used / usage.size) * 100)}%)` : '';
  const cost = usage.cost ? formatCost(usage.cost, locale) : '—';
  return `${formatTokens(usage.used)} / ${formatTokens(usage.size)}${pct} · ${cost}`;
}

export type FieldKind = 'cwd' | 'mode' | 'model' | 'thought_level' | 'usage' | 'other';

/** Config rows of their own, in row order (#36); the remaining categories go under Other Settings. */
const CONFIG_FIELDS: readonly ('model' | 'thought_level' | 'mode')[] = [
  'model',
  'thought_level',
  'mode',
];

/** Categories without a row of their own (for now, #36): listed under Other Settings, still changeable. */
const OTHER_CATEGORIES: readonly Exclude<ConfigCategory, 'other'>[] = ['model_config', 'speed'];

const FIELD_LABELS: Record<FieldKind, string> = {
  cwd: 'Working Directory',
  mode: 'Mode',
  model: 'Model',
  thought_level: 'Thought Level',
  usage: 'Context',
  other: 'Other Settings',
};

/** The options under Other Settings: Model Config and Speed (#36), then every `other`-category option. */
export function otherSettings(session: SessionLive): ConfigView[] {
  return [
    ...OTHER_CATEGORIES.flatMap((c) => {
      const view = getConfig(session, c);
      return view ? [view] : [];
    }),
    ...getOtherConfig(session),
  ];
}

export interface FieldRow {
  field: FieldKind;
  label: string;
  description: string;
  tooltip: string;
  contextValue: string;
  /** For config fields: the option shown (incl. legacy modes). */
  config?: ConfigView | undefined;
}

/**
 * Expanded children in spec order (#36): Working Directory, Model, Thought Level, Mode, Context, Other Settings.
 * Config rows appear only for categories the agent exposes (legacy modes count as Mode); Context only once
 * reported; Other Settings only if it has any option.
 */
export function fieldRows(session: SessionLive, locale?: string): FieldRow[] {
  const rows: FieldRow[] = [
    {
      field: 'cwd',
      label: FIELD_LABELS.cwd,
      description: session.record.cwd,
      tooltip: [session.record.cwd, ...session.record.additionalDirectories].join('\n'),
      contextValue: 'soliscodeAiCoder.field.cwd',
    },
  ];
  for (const field of CONFIG_FIELDS) {
    const config = getConfig(session, field);
    if (!config) continue;
    const shown = resolvedLabel(config);
    const value = shown === config.currentLabel ? shown : `${shown} (${config.currentLabel})`;
    rows.push({
      field,
      label: FIELD_LABELS[field],
      description: shown,
      tooltip: `${config.option.name}: ${value}${config.option.description ? `\n${config.option.description}` : ''}`,
      contextValue: `soliscodeAiCoder.field.${field}`,
      config,
    });
  }
  if (session.usage) {
    const u = session.usage;
    rows.push({
      field: 'usage',
      label: FIELD_LABELS.usage,
      description: formatUsage(u, locale),
      tooltip: `Context: ${u.used} of ${u.size} tokens\nCost: ${u.cost ? `${u.cost.amount} ${u.cost.currency}` : 'not reported'}`,
      contextValue: 'soliscodeAiCoder.field.usage',
    });
  }
  const other = otherSettings(session);
  if (other.length) {
    rows.push({
      field: 'other',
      label: FIELD_LABELS.other,
      description: `${other.length}`,
      tooltip: other.map((o) => `${o.option.name}: ${o.currentLabel}`).join('\n'),
      contextValue: 'soliscodeAiCoder.field.other',
    });
  }
  return rows;
}

/**
 * Space-separated tokens for `viewItem` when-clauses, e.g. `soliscodeAiCoder.session active pinned`.
 * Menus match with `viewItem =~ /\bactive\b/`.
 */
export function sessionContextValue(store: SessionStore, session: SessionLive): string {
  const tokens = ['soliscodeAiCoder.session'];
  if (session.state === 'running' || session.state === 'requires_action') tokens.push('active');
  tokens.push(session.record.pinned ? 'pinned' : 'unpinned');
  tokens.push(session.record.archived ? 'archived' : 'unarchived');
  if (session.connected) tokens.push('connected');
  else if (session.issue?.kind !== 'reconnecting') tokens.push('disconnected');
  if (session.connected && session.capabilities?.delete) tokens.push('deletable');
  if (store.aggregateState(session.id) === 'requires_action') tokens.push('needsAction');
  return tokens.join(' ');
}

const STATE_RANK: Partial<Record<string, number>> = { requires_action: 0, running: 1 };

/** Root order: pinned first, then needing action, running, then most recent activity. */
export function sortSessions(store: SessionStore, sessions: SessionLive[]): SessionLive[] {
  return [...sessions].sort((a, b) => {
    if (a.record.pinned !== b.record.pinned) return a.record.pinned ? -1 : 1;
    const ra = STATE_RANK[store.aggregateState(a.id) ?? ''] ?? 2;
    const rb = STATE_RANK[store.aggregateState(b.id) ?? ''] ?? 2;
    if (ra !== rb) return ra - rb;
    return b.record.lastSeenAt.localeCompare(a.record.lastSeenAt);
  });
}

export interface PickItem {
  label: string;
  description?: string | undefined;
  detail?: string | undefined;
  /** Separator rows carry no value. */
  separator?: boolean | undefined;
  value?: string | boolean | undefined;
  picked?: boolean | undefined;
}

/** QuickPick items for a config option: groups become separators; booleans are On/Off. */
export function configPickItems(view: ConfigView): PickItem[] {
  const { option } = view;
  if (option.type === 'boolean') {
    return [
      { label: 'On', value: true, picked: option.currentValue === true },
      { label: 'Off', value: false, picked: option.currentValue !== true },
    ].map((i) => ({ ...i, description: i.picked ? 'current' : undefined }));
  }
  const items: PickItem[] = [];
  let group: string | undefined;
  for (const choice of option.choices) {
    if (option.grouped && choice.groupId !== group) {
      group = choice.groupId;
      items.push({ label: choice.groupName ?? choice.groupId ?? '', separator: true });
    }
    const current = String(option.currentValue) === choice.value;
    items.push({
      label: choice.name,
      description: current ? 'current' : choice.description,
      value: choice.value,
      picked: current,
    });
  }
  return items;
}

/** Tooltip lines for a session row (all collapsed and expanded fields; the state repeated in words). */
export function sessionTooltipLines(
  store: SessionStore,
  session: SessionLive,
  harness: string,
  locale?: string,
): [string, string][] {
  const lines: [string, string][] = [
    ['Session', sessionTitle(session)],
    ['Session ID', session.id],
    ['State', statusOf(store, session).label],
    ['Harness', harness],
  ];
  for (const row of fieldRows(session, locale)) {
    if (row.field === 'other') {
      for (const o of otherSettings(session)) lines.push([o.option.name, o.currentLabel]);
    } else {
      lines.push([row.label, row.description]);
    }
  }
  if (session.record.pinned) lines.push(['Pinned', 'yes']);
  if (session.record.archived) lines.push(['Archived', 'yes']);
  return lines;
}
