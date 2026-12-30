/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** How often each polled repository's refs are read (#372). */
const REF_POLL_MS = 5000;

/** One polled repository: how to read its refs, and what to do when they changed. */
export interface PolledRefs {
  /** Names the repository in error reports. */
  readonly label: string;
  /** The refs as one comparable text; undefined skips this reading (nothing compared, nothing reported). */
  read(): Promise<string | undefined>;
  changed(): void;
}

interface Entry {
  readonly refs: PolledRefs;
  last?: string;
}

/**
 * The fallback for missed ref watcher events (#372). On Linux, VS Code's file watcher can miss a folder that
 * appears right below a new one (`refs/remotes/origin` on a first fetch, `refs/heads/fix/` for `fix/foo`) and then
 * reports nothing inside it, ever. A repository's refs are read once when it is added (the baseline), then every
 * `intervalMs`; a difference from the last reading calls `changed`. A skipped or failed reading keeps the last one.
 * A change the watcher did report is reported again by the next round: one redundant refresh, never a lost one.
 * The next round starts only once every read of this one has settled, so a slow git never piles up.
 */
export class RefPoller {
  private readonly polled = new Set<Entry>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** A round is running: the next one is scheduled when it settles. */
  private running = false;
  private disposed = false;

  constructor(
    private readonly intervalMs = REF_POLL_MS,
    private readonly onError: (label: string, err: unknown) => void = () => undefined,
  ) {}

  /** Polls `refs` until the returned handle is disposed. */
  add(refs: PolledRefs): { dispose(): void } {
    const entry: Entry = { refs };
    if (this.disposed) return { dispose: () => undefined };
    this.polled.add(entry);
    void this.check(entry);
    this.schedule();
    return {
      dispose: () => {
        this.polled.delete(entry);
        if (this.polled.size === 0) this.stop();
      },
    };
  }

  /** One round over every polled repository (exposed for tests). */
  async poll(): Promise<void> {
    await Promise.all([...this.polled].map((entry) => this.check(entry)));
  }

  dispose(): void {
    this.disposed = true;
    this.polled.clear();
    this.stop();
  }

  private async check(entry: Entry): Promise<void> {
    let refs: string | undefined;
    try {
      refs = await entry.refs.read();
    } catch (err) {
      this.onError(entry.refs.label, err);
      return;
    }
    // Skipped, or removed while git ran.
    if (refs === undefined || !this.polled.has(entry)) return;
    const changed = entry.last !== undefined && refs !== entry.last;
    entry.last = refs;
    if (changed) entry.refs.changed();
  }

  private schedule(): void {
    if (this.timer || this.running || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.running = true;
      void this.poll().finally(() => {
        this.running = false;
        if (this.polled.size > 0) this.schedule();
      });
    }, this.intervalMs);
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
