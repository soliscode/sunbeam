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
 * A picker closes when its request is answered elsewhere or cancelled.
 */
export class InteractionPrompts {
  private readonly subscription: { dispose(): void };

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
   * Asks about the request `key` and applies the answer. Dismissing the picker leaves the request pending. False when
   * the request is not pending or was not answered here.
   */
  async respond(key: string): Promise<boolean> {
    const pending = this.interactions.get(key);
    if (!pending) return false;
    const closed = new AbortController();
    const settled = this.interactions.onDidSettle((k) => {
      if (k === key) closed.abort();
    });
    try {
      if (pending.request.kind === 'permission') {
        const outcome = await this.pickers.requestPermission(pending.request.value, closed.signal);
        return (
          outcome.outcome === 'selected' &&
          this.interactions.answerPermission(key, outcome.optionId)
        );
      }
      const result = await this.pickers.elicit(pending.request.value, closed.signal);
      return result.action !== 'cancel' && this.interactions.answerElicitation(key, result);
    } finally {
      settled.dispose();
    }
  }

  /** No card shows the request, so dismissing its picker cancels it: the user could not get back to it. */
  private async askWithoutCard(key: string): Promise<void> {
    try {
      await this.respond(key);
    } catch (err) {
      this.logger.warn(`Could not ask about an agent's request: ${errorMessage(err)}`);
    }
    this.interactions.cancel(key);
  }

  dispose(): void {
    this.subscription.dispose();
  }
}
