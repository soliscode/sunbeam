/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { randomUUID } from 'node:crypto';
import { type InteractionBroker } from '../acp/InteractionBroker';
import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from '../acp/types';
import { Emitter } from '../util/emitter';
import { type SessionStore } from './SessionStore';
import {
  elicitationAnswers,
  type ElicitationAnswers,
  type ElicitationSchema,
  type InteractionDetail,
} from './types';

/** A request waiting for the user's answer: plain data, so a host can send it to its clients. */
export interface PendingInteraction {
  /** Unique, also across restarts (#315). */
  readonly key: string;
  readonly request:
    | { readonly kind: 'permission'; readonly value: PermissionRequest }
    | { readonly kind: 'elicitation'; readonly value: ElicitationRequest };
  /**
   * The session or subagent whose transcript shows the request as a card. Undefined when no known session asks (v2
   * `requestId` elicitations, e.g. during sign-in): a client has to show it by itself.
   */
  readonly sessionId: string | undefined;
}

interface Waiting {
  readonly pending: PendingInteraction;
  resolve(answer: PermissionOutcome | ElicitationResult): void;
}

function permissionDetail(r: PermissionRequest): InteractionDetail {
  return {
    kind: 'permission',
    title: r.title,
    ...(r.description ? { description: r.description } : {}),
    ...(r.toolCallId ? { toolCallId: r.toolCallId } : {}),
    options: r.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
  };
}

function elicitationDetail(r: ElicitationRequest): InteractionDetail {
  const s = r.requestedSchema;
  const schema: ElicitationSchema | undefined = s
    ? {
        ...(s.title ? { title: s.title } : {}),
        ...(s.description ? { description: s.description } : {}),
        properties: s.properties ?? {},
        required: s.required ?? [],
      }
    : undefined;
  return {
    kind: 'elicitation',
    mode: r.mode,
    message: r.message,
    ...(schema ? { schema } : {}),
    ...(r.url ? { url: r.url } : {}),
    ...(r.elicitationId ? { elicitationId: r.elicitationId } : {}),
  };
}

function permissionLabel(request: PermissionRequest, outcome: PermissionOutcome): string {
  if (outcome.outcome === 'cancelled') return 'Cancelled';
  return request.options.find((o) => o.optionId === outcome.optionId)?.name ?? outcome.optionId;
}

function elicitationLabel(result: ElicitationResult): string {
  return result.action === 'accept'
    ? 'Accepted'
    : result.action === 'decline'
      ? 'Declined'
      : 'Cancelled';
}

/**
 * Agent → user requests (overview §3.4, phase 6 §5), owned by the core (decision record 0002 §3): it holds each request
 * until a client answers it or the turn is cancelled, and never asks the user itself. Requests of a known session are
 * also recorded in the store (→ `requires_action`, a card in that session's transcript). The first answer wins.
 * Permissions are never answered automatically: without a client, a request keeps waiting.
 */
export class PendingInteractions implements InteractionBroker {
  private inner: InteractionBroker | undefined;
  private readonly waiting = new Map<string, Waiting>();
  private readonly requestEmitter = new Emitter<PendingInteraction>();
  /** A request started to wait for an answer. */
  readonly onDidRequest = this.requestEmitter.event;
  private readonly settleEmitter = new Emitter<string>();
  /** The request with this key was answered or cancelled (its card already says so): whatever still shows it can go. */
  readonly onDidSettle = this.settleEmitter.event;

  constructor(
    private readonly store: SessionStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Tests: answer through `broker` instead of the clients, which are not told. `undefined` restores them. */
  setInner(broker: InteractionBroker | undefined): void {
    this.inner = broker;
  }

  /** The requests waiting for an answer, oldest first. */
  get pending(): PendingInteraction[] {
    return [...this.waiting.values()].map((w) => w.pending);
  }

  get(key: string): PendingInteraction | undefined {
    return this.waiting.get(key)?.pending;
  }

  /** Answers a permission request with one of its options. False when not pending or not an option. */
  answerPermission(key: string, optionId: string): boolean {
    const w = this.waiting.get(key);
    if (w?.pending.request.kind !== 'permission') return false;
    if (!w.pending.request.value.options.some((o) => o.optionId === optionId)) return false;
    w.resolve({ outcome: 'selected', optionId });
    return true;
  }

  /** Answers an elicitation. False when not pending. */
  answerElicitation(key: string, result: ElicitationResult): boolean {
    const w = this.waiting.get(key);
    if (w?.pending.request.kind !== 'elicitation') return false;
    w.resolve(result);
    return true;
  }

  /** Ends a request without an answer, as cancelled. False when not pending. */
  cancel(key: string): boolean {
    const w = this.waiting.get(key);
    if (!w) return false;
    w.resolve(
      w.pending.request.kind === 'permission' ? { outcome: 'cancelled' } : { action: 'cancel' },
    );
    return true;
  }

  /** Holds `request` until it is answered; `card`: recorded in the store for its session, with its outcome. */
  private track<T extends PermissionOutcome | ElicitationResult>(
    request: PendingInteraction['request'],
    signal: AbortSignal,
    ask: (inner: InteractionBroker) => Promise<T>,
    cancelled: T,
    card:
      | {
          sessionId: string;
          title: string;
          detail: InteractionDetail;
          label: (answer: T) => string;
          answers?: (answer: T) => ElicitationAnswers | undefined;
        }
      | undefined,
  ): Promise<T> {
    // Cached cards keep their keys across restarts, so a key must never be used twice (#315).
    const key = `${request.kind}-${randomUUID()}`;
    if (card) {
      // Async questions (#84) do not block the turn: the session stays running while they are open.
      const async = request.kind === 'elicitation' && request.value.async === true;
      this.store.addPending(
        {
          key,
          sessionId: card.sessionId,
          kind: request.kind,
          title: card.title,
          createdAt: this.now().toISOString(),
          ...(async ? { async } : {}),
        },
        card.detail,
      );
    }
    const record = (answer: T) => {
      if (card) this.store.removePending(key, card.label(answer), card.answers?.(answer));
    };
    // Cancelled before anyone could be asked: nobody is told, and the card says so.
    if (signal.aborted) {
      record(cancelled);
      return Promise.resolve(cancelled);
    }
    return new Promise<T>((resolve) => {
      const settle = (value: T) => {
        // Only the first answer counts.
        if (!this.waiting.delete(key)) return;
        signal.removeEventListener('abort', abort);
        record(value);
        resolve(value);
        this.settleEmitter.fire(key);
      };
      // At once, not in a later microtask: an answer given after the cancellation must not win.
      const abort = () => {
        settle(cancelled);
      };
      const pending: PendingInteraction = { key, request, sessionId: card?.sessionId };
      this.waiting.set(key, {
        pending,
        resolve: (a) => {
          settle(a as T);
        },
      });
      signal.addEventListener('abort', abort, { once: true });
      if (!this.inner) {
        this.requestEmitter.fire(pending);
        return;
      }
      try {
        void ask(this.inner).then(settle, abort);
      } catch {
        abort();
      }
    });
  }

  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> {
    return this.track<PermissionOutcome>(
      { kind: 'permission', value: request },
      signal,
      (inner) => inner.requestPermission(request, signal),
      { outcome: 'cancelled' },
      this.store.get(request.sessionId)
        ? {
            sessionId: request.sessionId,
            title: request.title,
            detail: permissionDetail(request),
            label: (o) => permissionLabel(request, o),
          }
        : undefined,
    );
  }

  elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult> {
    const sessionId = request.sessionId;
    return this.track<ElicitationResult>(
      { kind: 'elicitation', value: request },
      signal,
      (inner) => inner.elicit(request, signal),
      { action: 'cancel' },
      sessionId && this.store.get(sessionId)
        ? {
            sessionId,
            title: request.message,
            detail: elicitationDetail(request),
            label: elicitationLabel,
            answers: (r) =>
              r.action === 'accept' ? elicitationAnswers(r.content ?? {}) : undefined,
          }
        : undefined,
    );
  }

  elicitationComplete(elicitationId: string): void {
    this.store.completeElicitation(elicitationId);
    this.inner?.elicitationComplete?.(elicitationId);
  }
}
