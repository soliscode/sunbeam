/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */
import type { PromptAttachment, QueuedPrompt, SessionLive } from './types';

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
 * or the user message it echoes. Not command lists, modes, config, usage or titles, which come at any time. #379
 * review: nor terminal output or session messages, which a background command of an earlier turn or another session
 * can send at any time.
 */
const TURN_UPDATES: ReadonlySet<string> = new Set([
  'user_message_chunk',
  'user_message',
  'agent_message_chunk',
  'agent_message',
  'agent_thought_chunk',
  'agent_thought',
  'tool_call',
  'plan',
  'plan_update',
]);

/** Updates of a tool call: a turn's only for a tool call the session did not have yet (#379 review). */
const TOOL_CALL_UPDATES: ReadonlySet<string> = new Set([
  'tool_call_update',
  'tool_call_content_chunk',
]);

/**
 * Whether `update` shows that the agent took the prompt being sent (#369, #375). `knownToolCall`: whether the session
 * already had that tool call before this update; an update of a tool call from an earlier turn (still running in the
 * background) does not count, one first seen now does.
 */
export function showsTurn(
  update: { sessionUpdate: string; toolCallId?: unknown },
  knownToolCall: (toolCallId: string) => boolean,
): boolean {
  if (TURN_UPDATES.has(update.sessionUpdate)) return true;
  if (!TOOL_CALL_UPDATES.has(update.sessionUpdate)) return false;
  return typeof update.toolCallId === 'string' && !knownToolCall(update.toolCallId);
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
