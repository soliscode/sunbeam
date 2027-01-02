/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import {
  type KeyValueStore,
  parseSessionRecords,
  type RecordStore,
} from '@soliscode/sunbeam-core/model/persistence';
import { type SessionRecord } from '@soliscode/sunbeam-core/model/types';

export const RECORDS_KEY = 'sunbeam.sessionRecords';

/** Top-level session records in `workspaceState`. Writes are debounced; subagents are never persisted. */
export class RecordPersistence implements RecordStore {
  private records = new Map<string, SessionRecord>();
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> = Promise.resolve();
  /** Ids in the last stored list (#375): a session missing here has no stored record yet. */
  private stored = new Set<string>();

  constructor(
    private readonly kv: KeyValueStore,
    private readonly debounceMs = 300,
  ) {
    for (const r of parseSessionRecords(kv.get(RECORDS_KEY))) this.records.set(r.id, r);
    this.stored = new Set(this.records.keys());
  }

  /** Whether session `id`'s record is in the stored list, not only waiting for the debounced write (#375). */
  isStored(id: string): boolean {
    return this.stored.has(id);
  }

  load(): SessionRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  get(id: string): SessionRecord | undefined {
    const r = this.records.get(id);
    return r ? { ...r } : undefined;
  }

  upsert(record: SessionRecord): void {
    this.records.set(record.id, { ...record });
    this.schedule();
  }

  remove(id: string): void {
    if (this.records.delete(id)) this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.debounceMs);
    this.timer.unref();
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const snapshot = [...this.records.values()];
    // #375: a failed write does not fail every later one (it rejects only its own callers).
    this.writing = this.writing
      .catch(() => undefined)
      .then(() => this.kv.update(RECORDS_KEY, snapshot))
      .then(() => {
        this.stored = new Set(snapshot.map((r) => r.id));
      });
    await this.writing;
  }
}
