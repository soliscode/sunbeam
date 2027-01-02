/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type KeyValueStore, type QueueStore } from '@soliscode/sunbeam-core/model/persistence';
import { parseSavedQueues, type SavedPrompt } from '@soliscode/sunbeam-core/model/queuePersistence';
import { type Logger } from '@soliscode/sunbeam-core/util/logger';

/** workspaceState key for the prompts queued per session (#316). */
export const QUEUED_PROMPTS_KEY = 'sunbeam.queuedPrompts';

/**
 * #316: queued prompts per top-level session in `workspaceState`, written at once on every change (no debounce: a
 * crash right after must not lose them). Removed with the session, not when the store unloads it.
 *
 * #369: a write takes its snapshot when it runs, so the changes made together (a queue moving to another session) are
 * stored together, never half of them; `after` holds the writes until a session's record is stored.
 *
 * #375: a record that could not be stored holds the writes (the stored queues stay as they were, under sessions that
 * have records) until a later write stores it; records asked for meanwhile are waited for too, however many come.
 */
export class QueuePersistence implements QueueStore {
  private saved: Map<string, SavedPrompt[]>;
  private writing: Promise<boolean> = Promise.resolve(true);
  /** A write is waiting to run; changes until it runs go with it. */
  private pending = false;
  /** Records to store before the next write, oldest first; `done` is the running attempt. */
  private readonly records: {
    store: () => Promise<unknown>;
    key?: string | undefined;
    done?: Promise<boolean> | undefined;
  }[] = [];

  constructor(
    private readonly kv: KeyValueStore,
    private readonly logger?: Logger,
  ) {
    this.saved = parseSavedQueues(kv.get(QUEUED_PROMPTS_KEY));
  }

  /** The prompts a closed window left for session `id`. */
  get(id: string): SavedPrompt[] {
    return this.saved.get(id) ?? [];
  }

  /** Saves what session `id` would give back now (nothing: its entry goes). */
  save(id: string, prompts: SavedPrompt[]): void {
    if (!prompts.length && !this.saved.has(id)) return;
    // A copy: the write reads it later, and the caller may change its list meanwhile.
    if (prompts.length) this.saved.set(id, structuredClone(prompts));
    else this.saved.delete(id);
    this.write();
  }

  /** The session is gone (deleted, forgotten, replaced), or no longer has a record. */
  remove(id: string): void {
    if (this.saved.delete(id)) this.write();
  }

  /** Drops entries of sessions without a record (removed by an older version or another window). */
  prune(keep: (id: string) => boolean): void {
    let changed = false;
    for (const id of [...this.saved.keys()]) {
      if (keep(id)) continue;
      this.saved.delete(id);
      changed = true;
    }
    if (changed) this.write();
  }

  /**
   * Settles once the changes made so far are stored: true, or false when that write failed (logged, never thrown).
   */
  flush(): Promise<boolean> {
    return this.writing;
  }

  /**
   * #369: the next writes wait for `store` (it stores a new session's record, and starts now), so prompts saved under
   * its id are never stored without it: the next start would drop them as a removed session's. #375: when it fails,
   * the writes are held and the next one calls it again. `key` (#379 review): while a record with this key is still
   * waited for, asking again adds nothing.
   */
  after(store: () => Promise<unknown>, key?: string): void {
    if (key !== undefined && this.records.some((r) => r.key === key)) return;
    this.records.push({ store, key, done: settled(store()) });
  }

  /** Waits for every record asked for, also those asked for meanwhile (#375); false when one is not stored. */
  private async recordsStored(): Promise<boolean> {
    for (let next = this.records[0]; next; next = this.records[0]) {
      next.done ??= settled(next.store());
      if (!(await next.done)) {
        // Tried again by the next write. #379 review: the later ones too; their first attempts may have failed with
        // this one, and a stale failure would fail a write after storage works again.
        for (const r of this.records) r.done = undefined;
        return false;
      }
      this.records.shift();
    }
    return true;
  }

  private write(): void {
    if (this.pending) return;
    this.pending = true;
    this.writing = this.writing.then(async () => {
      const stored = await this.recordsStored();
      // The state when the write runs: later changes made meanwhile go with it.
      this.pending = false;
      if (!stored) {
        this.logger?.warn(
          'Could not save queued prompts: a session record could not be stored first',
        );
        return false;
      }
      const snapshot = Object.fromEntries(this.saved);
      try {
        await this.kv.update(QUEUED_PROMPTS_KEY, snapshot);
        return true;
      } catch (err) {
        // Never the prompts' text: only that saving failed.
        this.logger?.warn(
          `Could not save queued prompts: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    });
  }
}

/** Whether `work` succeeded, never rejecting. */
function settled(work: Promise<unknown>): Promise<boolean> {
  return work.then(
    () => true,
    () => false,
  );
}
