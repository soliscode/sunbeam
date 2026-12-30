/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */
import type { Logger } from '../util/logger';
import type { KeyValueStore } from './persistence';
import type { PromptAttachment, QueuedPrompt, SessionLive } from './types';

/** workspaceState key for the prompts queued per session (#316). */
export const QUEUED_PROMPTS_KEY = 'sunbeam.queuedPrompts';

/**
 * A queued prompt as saved: no image data (too large; `droppedImages` names them), no turn scope (in memory only), no
 * title (the composer gets the text back without it, as after a cancel).
 */
export type SavedPrompt = Omit<QueuedPrompt, 'id' | 'turn' | 'title'>;

/** Also after a failed send in an open window (#369), so it does not mention the window closing. */
export const MAYBE_SENT_NOTICE =
  'A queued prompt may already have been sent: check the chat before sending it again.';

/**
 * #375: `session/update` variants that only come from a turn (v1 and v2): the agent's answer, its tool calls and plan,
 * or the user message it echoes. Not command lists, modes, config, usage or titles, which come at any time.
 */
const TURN_UPDATES: ReadonlySet<string> = new Set([
  'user_message_chunk',
  'user_message',
  'agent_message_chunk',
  'agent_message',
  'agent_thought_chunk',
  'agent_thought',
  'tool_call',
  'tool_call_update',
  'tool_call_content_chunk',
  'plan',
  'plan_update',
  'terminal_update',
  'terminal_output_chunk',
  'session_message',
  'session_message_chunk',
]);

/** Whether an update of kind `kind` shows that the agent took the prompt being sent (#369, #375). */
export function showsTurn(kind: string): boolean {
  return TURN_UPDATES.has(kind);
}

/** Images named in a notice; the rest are counted. */
const NAMED_IMAGES = 3;

/** The composer's note for images a window reload left out of queued prompts, all of them counted. */
export function imagesNotSavedNotice(names: readonly string[]): string {
  const shown = names.slice(0, NAMED_IMAGES);
  const rest = names.length - shown.length;
  const list = rest > 0 ? [...shown, `${rest} more`] : shown;
  const joined =
    list.length === 1
      ? (list[0] ?? '')
      : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1] ?? ''}`;
  const one = names.length === 1;
  return `${joined} ${one ? 'was' : 'were'} not kept when the window closed: attach ${one ? 'it' : 'them'} again.`;
}

/** #316: what the composer says when it gets `prompt` back from a window that closed. */
export function restoreNotices(prompt: Omit<QueuedPrompt, 'id'>): string[] {
  return [
    ...(prompt.maybeSent ? [MAYBE_SENT_NOTICE] : []),
    ...(prompt.droppedImages?.length ? [imagesNotSavedNotice(prompt.droppedImages)] : []),
  ];
}

/**
 * #316: what a session's composer would get back if the window closed now, oldest first: the draft a chat panel took
 * but has not saved yet, the restored draft no panel took, the prompt being sent (it may have been sent) and the
 * queue. Not the prompt being sent once the agent answers it (#369): the agent has it, so a reload must not give it
 * back.
 */
export function savedPrompts(node: SessionLive): SavedPrompt[] {
  const saved: SavedPrompt[] = [];
  if (node.handedDraft) saved.push(toSaved(node.handedDraft));
  if (node.restoredDraft) saved.push(toSaved(node.restoredDraft));
  if (node.sendingPrompt && node.sendingStage !== 'received')
    saved.push(toSaved(node.sendingPrompt, true));
  for (const q of node.queuedPrompts) saved.push(toSaved(q));
  return saved;
}

function toSaved(prompt: QueuedPrompt, sending = false): SavedPrompt {
  const attachments: PromptAttachment[] = [];
  const droppedImages = [...(prompt.droppedImages ?? [])];
  for (const a of prompt.attachments) {
    if (a.image) droppedImages.push(a.name);
    else
      attachments.push({
        uri: a.uri,
        name: a.name,
        ...(a.text !== undefined ? { text: a.text } : {}),
      });
  }
  return {
    text: prompt.text,
    attachments,
    ...(droppedImages.length ? { droppedImages } : {}),
    ...(sending || prompt.maybeSent ? { maybeSent: true } : {}),
  };
}

/**
 * #316: queued prompts per top-level session in `workspaceState`, written at once on every change (no debounce: a
 * crash right after must not lose them). Removed with the session, not when the store unloads it.
 *
 * #369: a write takes its snapshot when it runs, so the changes made together (a queue moving to another session) are
 * stored together, never half of them; `after` holds the writes until a session's record is stored.
 *
 * #375: a record that could not be stored holds the writes (the stored queues stay as they were, under sessions that
 * have records) until a later write stores it; records asked for meanwhile are waited for too, however many come.
 */
export class QueuePersistence {
  private saved: Map<string, SavedPrompt[]>;
  private writing: Promise<boolean> = Promise.resolve(true);
  /** A write is waiting to run; changes until it runs go with it. */
  private pending = false;
  /** Records to store before the next write, oldest first; `done` is the running attempt. */
  private readonly records: {
    store: () => Promise<unknown>;
    done?: Promise<boolean> | undefined;
  }[] = [];

  constructor(
    private readonly kv: KeyValueStore,
    private readonly logger?: Logger,
  ) {
    this.saved = parseSavedQueues(kv.get(QUEUED_PROMPTS_KEY));
  }

  /** The prompts a closed window left for session `id`. */
  get(id: string): SavedPrompt[] {
    return this.saved.get(id) ?? [];
  }

  /** Saves what session `node` would give back now (nothing: its entry goes). */
  save(node: SessionLive): void {
    const prompts = savedPrompts(node);
    const id = node.record.id;
    if (!prompts.length && !this.saved.has(id)) return;
    if (prompts.length) this.saved.set(id, prompts);
    else this.saved.delete(id);
    this.write();
  }

  /** The session is gone (deleted, forgotten, replaced), or no longer has a record. */
  remove(id: string): void {
    if (this.saved.delete(id)) this.write();
  }

  /** Drops entries of sessions without a record (removed by an older version or another window). */
  prune(keep: (id: string) => boolean): void {
    let changed = false;
    for (const id of [...this.saved.keys()]) {
      if (keep(id)) continue;
      this.saved.delete(id);
      changed = true;
    }
    if (changed) this.write();
  }

  /**
   * Settles once the changes made so far are stored: true, or false when that write failed (logged, never thrown).
   */
  flush(): Promise<boolean> {
    return this.writing;
  }

  /**
   * #369: the next writes wait for `store` (it stores a new session's record, and starts now), so prompts saved under
   * its id are never stored without it: the next start would drop them as a removed session's. #375: when it fails,
   * the writes are held and the next one calls it again.
   */
  after(store: () => Promise<unknown>): void {
    this.records.push({ store, done: settled(store()) });
  }

  /** Waits for every record asked for, also those asked for meanwhile (#375); false when one is not stored. */
  private async recordsStored(): Promise<boolean> {
    for (let next = this.records[0]; next; next = this.records[0]) {
      next.done ??= settled(next.store());
      if (!(await next.done)) {
        next.done = undefined; // Tried again by the next write.
        return false;
      }
      this.records.shift();
    }
    return true;
  }

  private write(): void {
    if (this.pending) return;
    this.pending = true;
    this.writing = this.writing.then(async () => {
      const stored = await this.recordsStored();
      // The state when the write runs: later changes made meanwhile go with it.
      this.pending = false;
      if (!stored) {
        this.logger?.warn(
          'Could not save queued prompts: a session record could not be stored first',
        );
        return false;
      }
      const snapshot = Object.fromEntries(this.saved);
      try {
        await this.kv.update(QUEUED_PROMPTS_KEY, snapshot);
        return true;
      } catch (err) {
        // Never the prompts' text: only that saving failed.
        this.logger?.warn(
          `Could not save queued prompts: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    });
  }
}

/** Whether `work` succeeded, never rejecting. */
function settled(work: Promise<unknown>): Promise<boolean> {
  return work.then(
    () => true,
    () => false,
  );
}

/** Stored data is untrusted (older versions, manual edits): keeps well-formed prompts only. */
export function parseSavedQueues(raw: unknown): Map<string, SavedPrompt[]> {
  const result = new Map<string, SavedPrompt[]>();
  if (!isObject(raw)) return result;
  for (const [id, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const prompts = (value as unknown[]).flatMap((p) => {
      const prompt = parseSavedPrompt(p);
      return prompt ? [prompt] : [];
    });
    if (prompts.length) result.set(id, prompts);
  }
  return result;
}

function parseSavedPrompt(raw: unknown): SavedPrompt | undefined {
  if (!isObject(raw) || typeof raw['text'] !== 'string') return undefined;
  const attachments = Array.isArray(raw['attachments'])
    ? (raw['attachments'] as unknown[]).flatMap((a) => {
        if (!isObject(a) || typeof a['uri'] !== 'string' || typeof a['name'] !== 'string')
          return [];
        const text = typeof a['text'] === 'string' ? a['text'] : undefined;
        return [{ uri: a['uri'], name: a['name'], ...(text !== undefined ? { text } : {}) }];
      })
    : [];
  const droppedImages = Array.isArray(raw['droppedImages'])
    ? (raw['droppedImages'] as unknown[]).filter((n): n is string => typeof n === 'string')
    : [];
  if (raw['text'].trim() === '' && !attachments.length && !droppedImages.length) return undefined;
  return {
    text: raw['text'],
    attachments,
    ...(droppedImages.length ? { droppedImages } : {}),
    ...(raw['maybeSent'] === true ? { maybeSent: true } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
