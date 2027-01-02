/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** How often each polled source is read (#372, #379). */
const POLL_MS = 5000;

/** One polled source (a repository's refs, a prompts folder): how to read it, and what to do when it changed. */
export interface PolledSource {
  /** Names the source in error reports. */
  readonly label: string;
  /** The source as one comparable text; undefined when it cannot be read now (the last reading stays). */
  read(): Promise<string | undefined>;
  /** Whether the timer rounds read this source now (a repository with a session in it); the baseline is always read. */
  wanted(): Promise<boolean>;
  changed(): void;
}

/** A polled source, as `add` returns it. */
export interface PollHandle {
  /**
   * The watcher reported a change of this source itself: the next round reports a change whatever it reads, so a
   * move back that the watcher then misses (A → B reported → A missed) is not compared against a stale reading.
   */
  touched(): void;
  dispose(): void;
}

interface Entry {
  readonly source: PolledSource;
  last?: string;
  /** The watcher reported a change since the last reading (see `touched`). */
  touched: boolean;
  /** The read running for this entry: a round never starts a second one beside it. */
  reading?: Promise<void> | undefined;
}

/**
 * The fallback for missed file watcher events. On Linux, VS Code's file watcher can miss a folder that appears right
 * below a new one and then reports nothing inside it, ever: `refs/remotes/origin` on a first fetch, `refs/heads/fix/`
 * for `fix/foo` (#372), `.sunbeam/prompts` (#379). A source is read once when it is added (the baseline), then every
 * `intervalMs` while it is `wanted`; a difference from the last reading calls `changed`. A failed reading keeps the
 * last one. The next round starts only once every read of this one has settled, and one source is never read twice
 * at once, so a slow read never piles up or answers out of order.
 */
export class ChangePoller {
  private readonly polled = new Set<Entry>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** A round is running: the next one is scheduled when it settles. */
  private running = false;
  private disposed = false;

  constructor(
    private readonly intervalMs = POLL_MS,
    private readonly onError: (label: string, err: unknown) => void = () => undefined,
  ) {}

  /** Polls `source` until the returned handle is disposed. */
  add(source: PolledSource): PollHandle {
    const entry: Entry = { source, touched: false };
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

  /** One round over every polled source (exposed for tests). */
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
      if (!baseline && !(await entry.source.wanted())) return;
      // Taken before the read: a watcher report during it is still owed to the next round.
      touched = entry.touched;
      entry.touched = false;
      const reading = await entry.source.read();
      if (reading === undefined || !this.polled.has(entry)) {
        entry.touched ||= touched;
        return;
      }
      const changed = entry.last !== undefined && (touched || reading !== entry.last);
      entry.last = reading;
      if (changed) entry.source.changed();
    } catch (err) {
      entry.touched ||= touched;
      // Removed meanwhile (a deleted worktree, a removed folder, the poller disposed): its failure is expected.
      if (this.polled.has(entry)) this.onError(entry.source.label, err);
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
