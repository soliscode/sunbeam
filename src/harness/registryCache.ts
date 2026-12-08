import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type RegistryDocument } from './types';

export const REGISTRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

interface CacheMeta {
  url: string;
  fetchedAt: number;
}

export interface RegistryResult {
  doc?: RegistryDocument | undefined;
  fetchedAt?: number | undefined;
  /** True when the returned document came from the on-disk cache. */
  fromCache: boolean;
  /** Set when fetching failed (the cached copy, if any, is still returned). */
  error?: string | undefined;
}

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** Validates the minimal shape we rely on; extra fields are ignored. */
export function parseRegistryDocument(text: string): RegistryDocument {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { agents?: unknown }).agents)) {
    throw new Error('Registry JSON has no "agents" array');
  }
  const agents = (raw as { agents: unknown[] }).agents.filter(
    (a): a is RegistryDocument['agents'][number] =>
      !!a && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string',
  );
  return { version: (raw as { version?: string }).version, agents };
}

/**
 * ACP Registry JSON cached in the extension's global storage. Refreshed at most once a day (unless forced);
 * works offline from the cache.
 */
export class RegistryCache {
  private memory?: { doc: RegistryDocument; meta: CacheMeta } | undefined;

  constructor(
    private readonly dir: string,
    private readonly fetchFn: FetchLike = fetch as unknown as FetchLike,
    private readonly now: () => number = Date.now,
  ) {}

  private get docPath(): string {
    return path.join(this.dir, 'registry.json');
  }
  private get metaPath(): string {
    return path.join(this.dir, 'registry.meta.json');
  }

  private async readCache(): Promise<{ doc: RegistryDocument; meta: CacheMeta } | undefined> {
    if (this.memory) return this.memory;
    try {
      const [text, metaText] = await Promise.all([
        fs.readFile(this.docPath, 'utf8'),
        fs.readFile(this.metaPath, 'utf8'),
      ]);
      this.memory = { doc: parseRegistryDocument(text), meta: JSON.parse(metaText) as CacheMeta };
      return this.memory;
    } catch {
      return undefined;
    }
  }

  async get(url: string, options: { force?: boolean } = {}): Promise<RegistryResult> {
    const cached = await this.readCache();
    const fresh =
      cached && cached.meta.url === url && this.now() - cached.meta.fetchedAt < REGISTRY_MAX_AGE_MS;
    if (cached && fresh && !options.force) {
      return { doc: cached.doc, fetchedAt: cached.meta.fetchedAt, fromCache: true };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let text: string;
      try {
        const res = await this.fetchFn(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        text = await res.text();
      } finally {
        clearTimeout(timer);
      }
      const doc = parseRegistryDocument(text);
      const meta: CacheMeta = { url, fetchedAt: this.now() };
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(this.docPath, text, 'utf8');
      await fs.writeFile(this.metaPath, JSON.stringify(meta), 'utf8');
      this.memory = { doc, meta };
      return { doc, fetchedAt: meta.fetchedAt, fromCache: false };
    } catch (err) {
      const error = `Could not fetch the ACP Registry: ${err instanceof Error ? err.message : String(err)}`;
      return { doc: cached?.doc, fetchedAt: cached?.meta.fetchedAt, fromCache: !!cached, error };
    }
  }
}
