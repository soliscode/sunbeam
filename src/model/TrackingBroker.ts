import { type InteractionBroker } from '../acp/InteractionBroker';
import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from '../acp/types';
import { type SessionStore } from './SessionStore';

/**
 * Records every pending permission / elicitation request in the store (→ `requires_action`) while the wrapped
 * broker (QuickPick now, chat cards in phase 6) asks the user. Entries are removed when answered or cancelled.
 */
export class TrackingBroker implements InteractionBroker {
  private sequence = 0;

  constructor(
    private readonly store: SessionStore,
    private inner: InteractionBroker,
    private readonly now: () => Date = () => new Date(),
  ) {}

  setInner(broker: InteractionBroker): void {
    this.inner = broker;
  }

  private async track<T>(
    sessionId: string | undefined,
    kind: 'permission' | 'elicitation',
    title: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = `${kind}-${++this.sequence}`;
    if (sessionId)
      this.store.addPending({ key, sessionId, kind, title, createdAt: this.now().toISOString() });
    try {
      return await run();
    } finally {
      if (sessionId) this.store.removePending(key);
    }
  }

  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> {
    return this.track(request.sessionId, 'permission', request.title, () =>
      this.inner.requestPermission(request, signal),
    );
  }

  elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult> {
    return this.track(request.sessionId, 'elicitation', request.message, () =>
      this.inner.elicit(request, signal),
    );
  }

  elicitationComplete(elicitationId: string): void {
    this.inner.elicitationComplete?.(elicitationId);
  }
}
