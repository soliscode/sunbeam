/*
 * Copyright 2027 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type InteractionBroker } from '@soliscode/sunbeam-core/acp/InteractionBroker';
import { type PendingInteractions } from '@soliscode/sunbeam-core/model/PendingInteractions';
import { errorMessage, type Logger } from '@soliscode/sunbeam-core/util/logger';

/**
 * Asks the user about pending requests with pickers (#410), where no chat card can: requests of no known session, as
 * soon as they arrive, and any request the user chose in "Respond to Pending Request…" (keyboard users, overview §6.3).
 * A picker closes when its request is answered elsewhere or cancelled. VS Code shows one picker at a time and a new one
 * dismisses the open one, so they are shown one after the other.
 */
export class InteractionPrompts {
  private readonly subscription: { dispose(): void };
  /** The end of the last picker asked for. */
  private last: Promise<unknown> = Promise.resolve();
  /** Closes the picker being shown. */
  private open: AbortController | undefined;
  private disposed = false;

  constructor(
    private readonly interactions: PendingInteractions,
    /** The pickers (`QuickPickInteractionBroker`). */
    private readonly pickers: InteractionBroker,
    private readonly logger: Logger,
  ) {
    this.subscription = interactions.onDidRequest((p) => {
      if (p.sessionId === undefined) void this.askWithoutCard(p.key);
    });
  }

  /**
   * Asks about the request `key` and applies the answer, after the pickers asked for before. Dismissing the picker
   * leaves the request pending. False when the request is not pending (any more) or was not answered here.
   */
  respond(key: string): Promise<boolean> {
    const result = this.last.then(() => this.show(key));
    this.last = result.catch(() => undefined);
    return result;
  }

  private async show(key: string): Promise<boolean> {
    const pending = this.interactions.get(key);
    if (!pending || this.disposed) return false;
    const closed = new AbortController();
    this.open = closed;
    const settled = this.interactions.onDidSettle((k) => {
      if (k === key) closed.abort();
    });
    try {
      if (pending.request.kind === 'permission') {
        const outcome = await this.pickers.requestPermission(pending.request.value, closed.signal);
        return (
          outcome.outcome === 'selected' &&
          !closed.signal.aborted &&
          this.interactions.answerPermission(key, outcome.optionId)
        );
      }
      const result = await this.pickers.elicit(pending.request.value, closed.signal);
      return (
        result.action !== 'cancel' &&
        !closed.signal.aborted &&
        this.interactions.answerElicitation(key, result)
      );
    } finally {
      settled.dispose();
      this.open = undefined;
    }
  }

  /** No card shows the request, so dismissing its picker cancels it: the user could not get back to it. */
  private async askWithoutCard(key: string): Promise<void> {
    try {
      await this.respond(key);
    } catch (err) {
      this.logger.warn(`Could not ask about an agent's request: ${errorMessage(err)}`);
    }
    if (!this.disposed) this.interactions.cancel(key);
  }

  /** Closes the open picker and shows no more; the requests stay pending until their connections close. */
  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.open?.abort();
  }
}
