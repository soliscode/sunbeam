import {
  type AvailableCommand,
  type ConfigOption,
  type Cost,
  type MessageRole,
  type ModesState,
  type Plan,
  type ReportedState,
  type ToolCallLocation,
} from './types';

/**
 * Patch value semantics used by v2 (and v1 updates): `undefined` = unchanged, `null` = clear, value = replace.
 */
export type Patch<T> = T | null | undefined;

export interface ToolCallPatch {
  title?: Patch<string>;
  name?: Patch<string>;
  kind?: Patch<string>;
  status?: Patch<string>;
  content?: Patch<unknown[]>;
  locations?: Patch<ToolCallLocation[]>;
  rawInput?: unknown;
  rawOutput?: unknown;
  canCancel?: Patch<boolean>;
}

export interface SubagentPatch {
  title?: Patch<string>;
  description?: Patch<string>;
  cwd?: Patch<string>;
  additionalDirectories?: Patch<string[]>;
  /** Replaced whole; `null` clears (state unconfirmed). */
  state?: Patch<ReportedState>;
  /** Replaced whole; omitted/null cancel = not allowed. */
  canCancel?: Patch<boolean>;
}

/** The single internal event vocabulary both protocol adapters produce. */
export type InternalEvent =
  | { type: 'MessageChunk'; role: MessageRole; messageId?: string; text: string; attachments?: unknown[] }
  | { type: 'MessageUpsert'; role: MessageRole; messageId: string; text: string; attachments?: unknown[] }
  | { type: 'ToolCallUpsert'; toolCallId: string; patch: ToolCallPatch; replace: boolean }
  | { type: 'ToolCallContentChunk'; toolCallId: string; content: unknown }
  | { type: 'PlanUpsert'; plan: Plan }
  | { type: 'PlanRemoved'; planId: string }
  | { type: 'ConfigOptionsReplaced'; options: ConfigOption[] }
  | { type: 'ModesReplaced'; modes: ModesState }
  | { type: 'ModeChanged'; modeId: string }
  | { type: 'TitleChanged'; title?: string | null; updatedAt?: string | null }
  | { type: 'UsageChanged'; used: number; size: number; cost: Patch<Cost> }
  | { type: 'SubagentUpsert'; childId: string; patch: SubagentPatch }
  | {
      type: 'SessionMessage';
      messageId: string;
      senderSessionId?: string;
      recipientSessionId?: string;
      text: string;
      chunk: boolean;
    }
  | { type: 'StateChanged'; state: ReportedState }
  | { type: 'Notice'; severity: string; title: string; description?: string }
  | { type: 'Compaction'; compactionId: string; status?: string; error?: string }
  | { type: 'CommandsChanged'; commands: AvailableCommand[] }
  | { type: 'ReplayComplete' }
  | { type: 'Unknown'; variant: string; raw: unknown };
