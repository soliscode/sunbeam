/**
 * Delegate launches still in progress (#29). Creating a worktree and setting up the agent's session can take
 * longer than the calling agent's MCP tool timeout, so `delegate` answers within its wait budget with a launch id
 * (`launch-N`) that the other tools accept until the delegate has its own id. One tracker per session's
 * registration (like prompt proposals): a session only sees its own launches.
 */
import { type DelegateTurnResult } from '../../model/DelegateSessions';
import { errorMessage } from '../../util/logger';

interface Started {
  delegateId: string;
  done: Promise<DelegateTurnResult>;
}

/** A launch's state: still starting, started (with the delegate's id), or failed (the error for the caller). */
export type LaunchState =
  | { state: 'starting'; started: Promise<Started> }
  | { state: 'started'; delegateId: string }
  | { state: 'failed'; error: string };

/** Settled launches kept so a late `get_delegate_result` still learns the outcome; older ones are forgotten. */
const KEEP_SETTLED = 20;

export const isLaunchId = (id: string) => /^launch-\d+$/.test(id);

export class LaunchTracker {
  private next = 1;
  private readonly entries = new Map<string, LaunchState>();

  /** Tracks a launch; returns its id. */
  track(started: Promise<Started>): string {
    const id = `launch-${this.next++}`;
    this.entries.set(id, { state: 'starting', started });
    started.then(
      (s) => {
        this.entries.set(id, { state: 'started', delegateId: s.delegateId });
        this.prune();
      },
      (err: unknown) => {
        this.entries.set(id, { state: 'failed', error: errorMessage(err) });
        this.prune();
      },
    );
    return id;
  }

  /** The launch's state, or undefined for an unknown or forgotten id. */
  get(id: string): LaunchState | undefined {
    return this.entries.get(id);
  }

  private prune(): void {
    const settled = [...this.entries].filter(([, e]) => e.state !== 'starting');
    for (const [id] of settled.slice(0, Math.max(0, settled.length - KEEP_SETTLED)))
      this.entries.delete(id);
  }
}
