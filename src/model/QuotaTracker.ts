import { Emitter, type Disposable, type Event } from '../util/emitter';
import { type SessionStore } from './SessionStore';
import { type QuotaSnapshot } from './types';

/** The quota of one harness (#183): the newest snapshot any of its sessions received. */
export interface HarnessQuota {
  harnessId: string;
  snapshot: QuotaSnapshot;
  /** A session of the harness that advertises `quota` is connected now. */
  connected: boolean;
}

/**
 * Account quota per harness (#183). Sessions of one harness share one account, so the newest snapshot of any of its
 * sessions stands for the harness. A snapshot outlives the connection that sent it (shown greyed out once no
 * session of the harness is connected); a harness that is disabled or removed is dropped. A snapshot without pools
 * is ignored while it is the first of its session's connection (the agent has not read its usage yet), so it never
 * hides a good one; after a non-empty one from the same session it means the limits are gone (an account change,
 * windows that reset) and the harness's entry is removed (#183 review).
 */
export class QuotaTracker implements Disposable {
  private readonly latest = new Map<string, QuotaSnapshot>();
  /** Sessions that sent a non-empty snapshot on their current connection. */
  private readonly reporting = new Set<string>();
  private readonly emitter = new Emitter<void>();
  readonly onDidChange: Event<void> = this.emitter.event;
  private readonly disposables: Disposable[] = [];

  constructor(
    private readonly store: SessionStore,
    /** Whether the harness exists and is enabled; others are dropped. */
    private readonly isEnabled: (harnessId: string) => boolean,
  ) {
    for (const s of store.topLevel()) this.take(s.id);
    this.disposables.push(
      store.onDidChangeSession((c) => {
        const node = store.getSession(c.sessionId);
        if (!node) return;
        if (c.keys.includes('connection') && !node.connected) this.reporting.delete(c.sessionId);
        if (c.keys.includes('quota') && this.take(c.sessionId)) this.emitter.fire(undefined);
        else if (c.keys.includes('connection') && this.latest.has(node.record.harnessId))
          this.emitter.fire(undefined);
      }),
    );
  }

  /** Records the session's snapshot when it is newer than the harness's; true when the entries changed. */
  private take(sessionId: string): boolean {
    const node = this.store.getSession(sessionId);
    const snapshot = node?.quota;
    if (!node) return false;
    // A new connection starts without a snapshot (`SessionService.listen`).
    if (!snapshot) {
      this.reporting.delete(sessionId);
      return false;
    }
    const harnessId = node.record.harnessId;
    if (!snapshot.pools.length) {
      if (!this.reporting.delete(sessionId)) return false;
      return this.latest.delete(harnessId);
    }
    this.reporting.add(sessionId);
    const known = this.latest.get(harnessId);
    if (known && known.receivedAt > snapshot.receivedAt) return false;
    if (known === snapshot) return false;
    this.latest.set(harnessId, snapshot);
    return true;
  }

  /** The registry changed (a harness disabled or removed): listeners read the list again. */
  harnessesChanged(): void {
    for (const id of [...this.latest.keys()]) if (!this.isEnabled(id)) this.latest.delete(id);
    this.emitter.fire(undefined);
  }

  /** Harnesses with quota, in the order they first reported it. */
  entries(): HarnessQuota[] {
    const out: HarnessQuota[] = [];
    for (const [harnessId, snapshot] of this.latest) {
      if (!this.isEnabled(harnessId)) continue;
      out.push({ harnessId, snapshot, connected: this.connectedSession(harnessId) !== undefined });
    }
    return out;
  }

  /** A connected session of the harness whose agent reports quota (to ask it for a fresh snapshot). */
  connectedSession(harnessId: string): string | undefined {
    return this.store
      .topLevel()
      .find((s) => s.record.harnessId === harnessId && s.connected && s.capabilities?.quota)?.id;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.emitter.dispose();
  }
}
