/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  parseSavedHistory,
  type SavedHistory,
  type TranscriptStore,
} from '@soliscode/sunbeam-core/model/persistence';
import { type CachedHistory } from '@soliscode/sunbeam-core/model/types';
import { type Logger } from '@soliscode/sunbeam-core/util/logger';

interface CacheFile extends SavedHistory {
  version: 2;
  sessionId: string;
}

/**
 * Bounded transcript cache per session (setting `sunbeam.transcript.cacheItems`, default 500 items) as
 * JSON files in the workspace `storageUri`, written debounced. Shown when the agent cannot replay history
 * (phase 8). Version 1 files (items only) are still read.
 */
export class TranscriptCache implements TranscriptStore {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly latest = new Map<string, () => CachedHistory>();
  /**
   * The tail of each session's write chain: writes run one at a time (they share the `.tmp` file), and `remove`
   * and `flush` wait for all of them, so a forgotten session's file is not written back.
   */
  private readonly writing = new Map<string, Promise<void>>();

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
    private readonly debounceMs = 1000,
  ) {}

  private file(sessionId: string): string {
    return path.join(this.dir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  }

  /** Writes the snapshot `snapshot()` returns at the end of the debounce window. */
  schedule(sessionId: string, snapshot: () => CachedHistory): void {
    this.latest.set(sessionId, snapshot);
    if (this.timers.has(sessionId)) return;
    const t = setTimeout(() => void this.track(sessionId), this.debounceMs);
    t.unref();
    this.timers.set(sessionId, t);
  }

  /**
   * Writes the snapshot now instead of at the end of the debounce window (after a write already running), and
   * drops the scheduled one: used when a request is answered, so a crash right after keeps the outcome (#317).
   */
  writeNow(sessionId: string, snapshot: () => CachedHistory): Promise<void> {
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.latest.set(sessionId, snapshot);
    return this.track(sessionId);
  }

  /** Drops a scheduled write (e.g. a replay that failed half-way must not overwrite the cache). */
  cancel(sessionId: string): void {
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.timers.delete(sessionId);
    this.latest.delete(sessionId);
  }

  private track(sessionId: string): Promise<void> {
    // A new schedule starts a new debounce window while this write waits for the previous one.
    this.timers.delete(sessionId);
    const previous = this.writing.get(sessionId) ?? Promise.resolve();
    const done = previous
      .then(() => this.write(sessionId))
      .finally(() => {
        if (this.writing.get(sessionId) === done) this.writing.delete(sessionId);
      });
    this.writing.set(sessionId, done);
    return done;
  }

  private async write(sessionId: string): Promise<void> {
    const snapshot = this.latest.get(sessionId);
    this.latest.delete(sessionId);
    if (!snapshot) return;
    try {
      const data: CacheFile = {
        version: 2,
        sessionId,
        savedAt: new Date().toISOString(),
        ...snapshot(),
      };
      await fs.mkdir(this.dir, { recursive: true });
      const target = this.file(sessionId);
      await fs.writeFile(`${target}.tmp`, JSON.stringify(data), 'utf8');
      await fs.rename(`${target}.tmp`, target);
    } catch (err) {
      this.logger.warn(
        `Could not write transcript cache for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** The cached history, or undefined when there is none or the file is unreadable. */
  async load(sessionId: string): Promise<SavedHistory | undefined> {
    try {
      return parseSavedHistory(JSON.parse(await fs.readFile(this.file(sessionId), 'utf8')));
    } catch {
      return undefined;
    }
  }

  async remove(sessionId: string): Promise<void> {
    this.cancel(sessionId);
    await this.writing.get(sessionId);
    await fs.rm(this.file(sessionId), { force: true });
  }

  /** Writes every pending cache file now and waits for writes already running. */
  async flush(): Promise<void> {
    const ids = [...this.timers.keys()];
    for (const id of ids) clearTimeout(this.timers.get(id));
    for (const id of ids) void this.track(id);
    await Promise.all(this.writing.values());
  }
}
