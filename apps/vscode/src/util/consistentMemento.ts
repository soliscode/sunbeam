/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * A `globalState` wrapper that does not lose writes (#184, #373). VS Code's extension host keeps a copy of the
 * extension's global state, and every change sent back from the main process replaces that copy:
 * - #184: the echo of an earlier write can land between a newer `update()` and its flush, so the flush sends the old
 *   state and the newer write is lost (checked in VS Code 1.150, `ExtensionMemento`).
 * - #373: the window flushes to the main process 100 ms later, and the main process sends every stored state back to
 *   all windows, the writer included. A state stored before a newer write can come back after that write was
 *   confirmed: reads return the old state, and the next write of any key stores it for good (VS Code 1.151,
 *   `Storage.acceptExternal`, `StorageDatabaseChannel`).
 *
 * The wrapper runs writes one at a time, reads its own pending values back, and checks the stored value after each
 * write (a lost write is written again). Each write also stores a marker: this wrapper's id and a write count. Stored
 * data with this wrapper's marker and a lower count, or with a marker this wrapper has written over, is an old copy of
 * its own: reads return the wrapper's latest values, and they are written back. Any other marker is a real change
 * (another window, Settings Sync) and is taken as it is. No VS Code import: the inner store is injected.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

/** The `Memento` surface the wrapper needs (VS Code `globalState`; a fake in tests). */
export interface MementoStore {
  keys(): readonly string[];
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** The marker key (#373). Hidden from `keys()`; not registered for Settings Sync. */
export const WRITE_MARK_KEY = 'sunbeam.writeMark';

/** Attempts per write before giving up: the first write and two repeats. */
const ATTEMPTS = 3;

interface WriteMark {
  w: string;
  n: number;
}

const isWriteMark = (v: unknown): v is WriteMark =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as Partial<WriteMark>).w === 'string' &&
  typeof (v as Partial<WriteMark>).n === 'number';

/** A marker as a set entry; no marker at all is one too (data from before #373). */
const markId = (v: unknown): string => (isWriteMark(v) ? `${v.w}#${String(v.n)}` : '');

type Freshness = 'current' | 'stale' | 'outside';

export class ConsistentMemento {
  /** Values written but not yet confirmed: what `get` returns until the write is confirmed. */
  private readonly pending = new Map<string, { value: unknown }>();
  private queue: Promise<void> = Promise.resolve();
  /** This wrapper's writes so far; the stored marker's count. */
  private count = 0;
  /** The latest good value of each key this wrapper wrote: what an old copy of its own is repaired with. */
  private readonly known = new Map<string, unknown>();
  /** Markers of other writers that this wrapper wrote over: data carrying one is older than its writes. */
  private readonly superseded = new Set<string>();
  private repairQueued = false;

  constructor(
    private readonly inner: MementoStore,
    /** Called when a write was lost and is repeated (for the log). */
    private readonly onLost: (key: string, attempt: number) => void = () => undefined,
    /** Called when an old copy of this wrapper's own data came back and is repaired (for the log). */
    private readonly onStale: () => void = () => undefined,
    private readonly writer: string = randomUUID(),
  ) {}

  keys(): readonly string[] {
    const keys = new Set(this.inner.keys());
    keys.delete(WRITE_MARK_KEY);
    const overrides = this.stale() ? [...this.known] : [];
    for (const [key, value] of [
      ...overrides,
      ...[...this.pending].map(([k, p]) => [k, p.value] as const),
    ])
      if (value === undefined) keys.delete(key);
      else keys.add(key);
    return [...keys];
  }

  // Same overloads as `vscode.Memento.get` (the wrapper stands in for `globalState`).
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- mirrors vscode.Memento.get
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    const pending = this.pending.get(key);
    let value: unknown;
    if (pending) value = pending.value;
    else if (this.stale() && this.known.has(key)) value = this.known.get(key);
    else value = this.inner.get(key);
    return value === undefined ? defaultValue : (value as T);
  }

  update(key: string, value: unknown): Promise<void> {
    // Stored as JSON, like VS Code does: later changes to `value` don't leak in, and comparisons match the store.
    const stored: unknown = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const entry = { value: stored };
    this.pending.set(key, entry);
    const done = this.enqueue(() => this.write(key, stored)).finally(() => {
      // A newer write of the same key keeps its own entry.
      if (this.pending.get(key) === entry) this.pending.delete(key);
    });
    return done;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const done = this.queue.then(task);
    this.queue = done.catch(() => undefined);
    return done;
  }

  /**
   * Whether the stored data is this wrapper's latest (`current`), an old copy of its own (`stale`) or changed by
   * someone else (`outside`). Also keeps `known` in step: a real change replaces what the wrapper would repair with.
   */
  private freshness(): Freshness {
    if (this.count === 0) return 'outside';
    const mark = this.inner.get(WRITE_MARK_KEY);
    if (isWriteMark(mark) && mark.w === this.writer) {
      if (mark.n < this.count) return 'stale';
    } else if (this.superseded.has(markId(mark))) return 'stale';
    else {
      // Another window wrote after this one: its data wins, and is what this wrapper builds on.
      this.known.clear();
      return 'outside';
    }
    // Current: a Settings Sync change keeps the marker, so take the stored values as the latest good ones.
    for (const key of this.known.keys()) this.known.set(key, this.inner.get(key));
    return 'current';
  }

  /** Writes the latest good values back over an old copy (not awaited here: VS Code sends them with the next flush). */
  private restore(): PromiseLike<void>[] {
    this.onStale();
    const writes = [...this.known].map(([key, value]) => this.inner.update(key, value));
    writes.push(this.inner.update(WRITE_MARK_KEY, { w: this.writer, n: this.count }));
    return writes;
  }

  private async write(key: string, value: unknown): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const freshness = this.freshness();
      const writes = freshness === 'stale' ? this.restore() : [];
      if (freshness === 'outside') this.superseded.add(markId(this.inner.get(WRITE_MARK_KEY)));
      const mark = { w: this.writer, n: ++this.count };
      writes.push(this.inner.update(key, value), this.inner.update(WRITE_MARK_KEY, mark));
      await Promise.all(writes);
      if (
        isDeepStrictEqual(this.inner.get(key), value) &&
        isDeepStrictEqual(this.inner.get(WRITE_MARK_KEY), mark)
      ) {
        this.known.set(key, value);
        return;
      }
      if (attempt >= ATTEMPTS)
        throw new Error(`Could not store "${key}": the value was overwritten ${ATTEMPTS} times.`);
      this.onLost(key, attempt);
    }
  }

  /** For reads: whether the stored data is an old copy of this wrapper's own; if so, a repair is queued. */
  private stale(): boolean {
    if (this.freshness() !== 'stale') return false;
    this.scheduleRepair();
    return true;
  }

  /** After a read found an old copy: write the latest good values back, even if nothing else is written. */
  private scheduleRepair(): void {
    if (this.repairQueued) return;
    this.repairQueued = true;
    void this.enqueue(async () => {
      this.repairQueued = false;
      if (this.freshness() === 'stale') await Promise.all(this.restore());
    }).catch(() => undefined);
  }
}
