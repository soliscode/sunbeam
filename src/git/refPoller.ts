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
  /** The refs as one comparable text; undefined when they cannot be read (the folder is gone). */
  read(): Promise<string | undefined>;
  /** Whether the timer rounds read this repository now (one with a session in it); the baseline is always read. */
  wanted(): Promise<boolean>;
  changed(): void;
}

/** A polled repository, as `add` returns it. */
export interface PollHandle {
  /**
   * The watcher reported a change of these refs itself: the next round reports a change whatever it reads, so a
   * move back that the watcher then misses (A → B reported → A missed) is not compared against a stale reading.
   */
  touched(): void;
  dispose(): void;
}

interface Entry {
  readonly refs: PolledRefs;
  last?: string;
  /** The watcher reported a change since the last reading (see `touched`). */
  touched: boolean;
  /** The read running for this entry: a round never starts a second one beside it. */
  reading?: Promise<void> | undefined;
}

/**
 * The fallback for missed ref watcher events (#372). On Linux, VS Code's file watcher can miss a folder that
 * appears right below a new one (`refs/remotes/origin` on a first fetch, `refs/heads/fix/` for `fix/foo`) and then
 * reports nothing inside it, ever. A repository's refs are read once when it is added (the baseline, whether or not
 * a session is in it yet), then every `intervalMs` while it is `wanted`; a difference from the last reading calls
 * `changed`. A failed reading keeps the last one. The next round starts only once every read of this one has
 * settled, and one repository is never read twice at once, so a slow git never piles up or answers out of order.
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
  add(refs: PolledRefs): PollHandle {
    const entry: Entry = { refs, touched: false };
    if (this.disposed) return { touched: () => undefined, dispose: () => undefined };
    this.polled.add(entry);
    void this.check(entry, true);
    this.schedule();
    return {
      touched: () => {
        entry.touched = true;
      },
      dispose: () => {
        this.polled.delete(entry);
        if (this.polled.size === 0) this.stop();
      },
    };
  }

  /** One round over every polled repository (exposed for tests). */
  async poll(): Promise<void> {
    await Promise.all([...this.polled].map((entry) => this.check(entry, false)));
  }

  dispose(): void {
    this.disposed = true;
    this.polled.clear();
    this.stop();
  }

  private check(entry: Entry, baseline: boolean): Promise<void> {
    entry.reading ??= this.read(entry, baseline).finally(() => {
      entry.reading = undefined;
    });
    return entry.reading;
  }

  private async read(entry: Entry, baseline: boolean): Promise<void> {
    let touched = false;
    try {
      if (!baseline && !(await entry.refs.wanted())) return;
      // Taken before the read: a watcher report during it is still owed to the next round.
      touched = entry.touched;
      entry.touched = false;
      const refs = await entry.refs.read();
      if (refs === undefined || !this.polled.has(entry)) {
        entry.touched ||= touched;
        return;
      }
      const changed = entry.last !== undefined && (touched || refs !== entry.last);
      entry.last = refs;
      if (changed) entry.refs.changed();
    } catch (err) {
      entry.touched ||= touched;
      // Removed meanwhile (a deleted worktree, the poller disposed): its failure is expected.
      if (this.polled.has(entry)) this.onError(entry.refs.label, err);
    }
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
