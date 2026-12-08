import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type Logger } from '../util/logger';
import { type SessionRecord, type TranscriptItem } from './types';

/** `vscode.Memento`-compatible key/value store (workspaceState). */
export interface KeyValueStore {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export const RECORDS_KEY = 'soliscodeAiCoder.sessionRecords';

/** Top-level session records in `workspaceState`. Writes are debounced; subagents are never persisted. */
export class RecordPersistence {
  private records = new Map<string, SessionRecord>();
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly kv: KeyValueStore,
    private readonly debounceMs = 300,
  ) {
    // Stored data is untrusted (older versions, manual edits): keep entries that have an id.
    const stored = kv.get(RECORDS_KEY);
    for (const r of Array.isArray(stored) ? (stored as unknown[]) : []) {
      if (r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string') {
        const record = r as SessionRecord;
        this.records.set(record.id, record);
      }
    }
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
    this.writing = this.writing.then(() => this.kv.update(RECORDS_KEY, snapshot));
    await this.writing;
  }
}

export const TRANSCRIPT_CACHE_LIMIT = 500;

interface CacheFile {
  version: 1;
  sessionId: string;
  savedAt: string;
  items: TranscriptItem[];
}

/**
 * Bounded transcript cache per session (last 500 items) as JSON files in the workspace `storageUri`, written
 * debounced. Read only by phase 8 (history when the agent cannot replay).
 */
export class TranscriptCache {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly latest = new Map<string, TranscriptItem[]>();

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
    private readonly debounceMs = 1000,
    private readonly limit = TRANSCRIPT_CACHE_LIMIT,
  ) {}

  private file(sessionId: string): string {
    return path.join(this.dir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  }

  schedule(sessionId: string, items: readonly TranscriptItem[]): void {
    this.latest.set(sessionId, items.slice(-this.limit));
    if (this.timers.has(sessionId)) return;
    const t = setTimeout(() => void this.write(sessionId), this.debounceMs);
    t.unref();
    this.timers.set(sessionId, t);
  }

  private async write(sessionId: string): Promise<void> {
    this.timers.delete(sessionId);
    const items = this.latest.get(sessionId);
    this.latest.delete(sessionId);
    if (!items) return;
    const data: CacheFile = { version: 1, sessionId, savedAt: new Date().toISOString(), items };
    try {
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

  async load(sessionId: string): Promise<{ savedAt: string; items: TranscriptItem[] } | undefined> {
    try {
      const data = JSON.parse(
        await fs.readFile(this.file(sessionId), 'utf8'),
      ) as Partial<CacheFile> | null;
      return data?.version === 1 && typeof data.savedAt === 'string' && Array.isArray(data.items)
        ? { savedAt: data.savedAt, items: data.items }
        : undefined;
    } catch {
      return undefined;
    }
  }

  async remove(sessionId: string): Promise<void> {
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.timers.delete(sessionId);
    this.latest.delete(sessionId);
    await fs.rm(this.file(sessionId), { force: true });
  }

  /** Writes every pending cache file now. */
  async flush(): Promise<void> {
    const ids = [...this.timers.keys()];
    for (const id of ids) clearTimeout(this.timers.get(id));
    await Promise.all(ids.map((id) => this.write(id)));
  }
}
