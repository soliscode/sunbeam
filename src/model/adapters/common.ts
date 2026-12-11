import { type Logger } from '../../util/logger';
import { toText } from '../../util/text';
import { type InternalEvent } from '../events';
import {
  KNOWN_CONFIG_CATEGORIES,
  LEGACY_PLAN_ID,
  type AvailableCommand,
  type ConfigCategory,
  type ConfigOption,
  type ConfigSelectChoice,
  type ModesState,
  type Plan,
  type PlanEntry,
  type ReportedState,
  type ToolCallLocation,
} from '../types';

export type Raw = Record<string, unknown>;

export function isRecord(v: unknown): v is Raw {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** Patch reading: undefined stays undefined (unchanged), null stays null (clear). */
export function patchStr(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === 'string' ? v : undefined;
}

/** Text of one ACP content block; non-text blocks are summarized and returned as attachments. */
function blockText(block: unknown): { text: string; attachment?: unknown } {
  if (!isRecord(block)) return { text: '' };
  switch (block['type']) {
    case 'text':
      return { text: str(block['text']) ?? '' };
    case 'resource_link':
      return {
        text: `[${str(block['name']) ?? str(block['uri']) ?? 'link'}](${str(block['uri']) ?? ''})`,
        attachment: block,
      };
    case 'resource': {
      const res = isRecord(block['resource']) ? block['resource'] : {};
      return { text: str(res['text']) ?? `[resource ${str(res['uri']) ?? ''}]`, attachment: block };
    }
    case 'image':
      // Shown inline by the chat (#59), not as text.
      return { text: '', attachment: block };
    default:
      return { text: `[${String(block['type'])}]`, attachment: block };
  }
}

export function blocksText(blocks: unknown): { text: string; attachments?: unknown[] } {
  const list = Array.isArray(blocks)
    ? blocks
    : blocks === undefined || blocks === null
      ? []
      : [blocks];
  const parts = list.map(blockText);
  const attachments = parts.flatMap((p) => (p.attachment === undefined ? [] : [p.attachment]));
  return {
    text: parts.map((p) => p.text).join(''),
    ...(attachments.length ? { attachments } : {}),
  };
}

function normalizeCategory(
  raw: unknown,
  logger: Logger,
): { category: ConfigCategory; rawCategory?: string } {
  if (raw === undefined || raw === null) return { category: 'other' };
  const value = toText(raw);
  if ((KNOWN_CONFIG_CATEGORIES as readonly string[]).includes(value))
    return { category: value as ConfigCategory };
  logger.info(`Unknown config option category "${value}" shown under "other"`);
  return { category: 'other', rawCategory: value };
}

/** Normalizes v1 (`id`, `group`) and v2 (`configId`, `groupId`) config options. */
export function normalizeConfigOptions(raw: unknown, logger: Logger): ConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ConfigOption[] = [];
  for (const o of raw) {
    if (!isRecord(o)) continue;
    const id = str(o['configId']) ?? str(o['id']);
    if (!id) continue;
    const choices: ConfigSelectChoice[] = [];
    let grouped = false;
    if (Array.isArray(o['options'])) {
      for (const entry of o['options']) {
        if (!isRecord(entry)) continue;
        if (Array.isArray(entry['options'])) {
          grouped = true;
          const groupId = str(entry['groupId']) ?? str(entry['group']);
          for (const c of entry['options']) {
            if (isRecord(c) && c['value'] !== undefined) {
              choices.push({
                value: toText(c['value']),
                name: str(c['name']) ?? toText(c['value']),
                description: str(c['description']),
                groupId,
                groupName: str(entry['name']),
              });
            }
          }
        } else if (entry['value'] !== undefined) {
          choices.push({
            value: toText(entry['value']),
            name: str(entry['name']) ?? toText(entry['value']),
            description: str(entry['description']),
          });
        }
      }
    }
    const type = str(o['type']) ?? 'select';
    if (type !== 'select' && type !== 'boolean')
      logger.info(`Unknown config option type "${type}" (${id}) kept read-only`);
    out.push({
      id,
      name: str(o['name']) ?? id,
      description: str(o['description']),
      ...normalizeCategory(o['category'], logger),
      type,
      currentValue: o['currentValue'],
      choices,
      grouped,
    });
  }
  return out;
}

export function normalizeModes(raw: unknown): ModesState | undefined {
  if (!isRecord(raw)) return undefined;
  const current = str(raw['currentModeId']);
  if (!current) return undefined;
  const available = Array.isArray(raw['availableModes'])
    ? raw['availableModes'].filter(isRecord).map((m) => ({
        id: String(m['id']),
        name: str(m['name']) ?? String(m['id']),
        description: str(m['description']),
      }))
    : [];
  return { current, available };
}

function entries(raw: unknown): PlanEntry[] {
  return Array.isArray(raw)
    ? raw.filter(isRecord).map((e) => ({
        content: str(e['content']) ?? '',
        priority: str(e['priority']),
        status: str(e['status']),
      }))
    : [];
}

/** `plan_update.plan` → Plan; an unknown `type` is kept raw (never drops the notification). */
export function normalizePlan(raw: unknown, logger: Logger): Plan | undefined {
  if (!isRecord(raw)) return undefined;
  const planId = str(raw['planId']);
  if (!planId) return undefined;
  if (raw['type'] === 'items') return { planId, type: 'items', entries: entries(raw['entries']) };
  if (raw['type'] === 'markdown')
    return { planId, type: 'markdown', content: str(raw['content']) ?? '', path: str(raw['path']) };
  logger.info(`Unknown plan type "${String(raw['type'])}" (${planId}) kept raw`);
  return { planId, type: String(raw['type']), raw };
}

export function legacyPlan(raw: Raw): Plan {
  return { planId: LEGACY_PLAN_ID, type: 'items', entries: entries(raw['entries']) };
}

export function normalizeLocations(raw: unknown): ToolCallLocation[] | null | undefined {
  if (raw === null) return null;
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(isRecord)
    .filter((l) => typeof l['path'] === 'string')
    .map((l) => ({
      path: l['path'] as string,
      ...(typeof l['line'] === 'number' ? { line: l['line'] } : {}),
    }));
}

export function normalizeCommands(raw: unknown): AvailableCommand[] {
  return Array.isArray(raw)
    ? raw.filter(isRecord).map((c) => {
        const input = isRecord(c['input']) ? c['input'] : undefined;
        return {
          name: str(c['name']) ?? '',
          description: str(c['description']),
          inputHint: str(input?.['hint']),
        };
      })
    : [];
}

export function normalizeState(raw: unknown): ReportedState | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw['state'] !== 'string') return undefined;
  return {
    state: raw['state'],
    ...(typeof raw['stopReason'] === 'string' ? { stopReason: raw['stopReason'] } : {}),
    ...(raw['error'] !== undefined && raw['error'] !== null ? { error: raw['error'] } : {}),
  };
}

/** `capabilities.cancel` support marker: present object = allowed; omitted/null capabilities or cancel = not allowed. */
export function cancelAllowed(capabilities: unknown): boolean | null | undefined {
  if (capabilities === undefined) return undefined;
  if (capabilities === null) return null;
  return isRecord(capabilities) && isRecord(capabilities['cancel']);
}

/**
 * Runs an adapter on one update and never throws: a failing mapping becomes an `Unknown` event (raw payload kept).
 */
export function safeAdapt(
  update: Raw,
  logger: Logger,
  adapt: (u: Raw) => InternalEvent[] | undefined,
): InternalEvent[] {
  const variant = String(update['sessionUpdate']);
  try {
    const events = adapt(update);
    if (events) return events;
    logger.info(`Unknown session/update variant "${variant}" kept raw`);
  } catch (err) {
    logger.warn(
      `Could not map session/update "${variant}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return [{ type: 'Unknown', variant, raw: update }];
}
