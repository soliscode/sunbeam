import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type FetchLike } from './registryCache';
import { type HarnessDefinition } from './types';

const FETCH_TIMEOUT_MS = 15_000;
const MAX_ICON_BYTES = 512 * 1024;
/** VS Code's default icon foregrounds, for SVGs drawn in `currentColor` (the ACP Registry's icons are). */
const LIGHT_FOREGROUND = '#424242';
const DARK_FOREGROUND = '#C5C5C5';

/** Where a harness icon comes from: a URL (downloaded once) or a local file. */
export type IconSource = { kind: 'url'; url: string } | { kind: 'file'; path: string };

/** Icon files for light and dark themes (the same file when the icon has no `currentColor`). */
export interface ThemedIconFiles {
  light: string;
  dark: string;
}

/**
 * The icon file or URL of a harness, if it has one: `icon` from the settings when it is an http(s) URL or an
 * absolute (or `~/`) path, else the ACP Registry's `iconUrl`. Codicon IDs give nothing: a chat tab icon must
 * be a file (`WebviewPanel.iconPath`).
 */
export function iconSource(
  def: Pick<HarnessDefinition, 'icon' | 'registry'> | undefined,
  home = os.homedir(),
): IconSource | undefined {
  const icon = def?.icon?.trim();
  if (icon) {
    if (/^https?:\/\//i.test(icon)) return { kind: 'url', url: icon };
    if (icon.startsWith('~/')) return { kind: 'file', path: path.join(home, icon.slice(2)) };
    if (path.isAbsolute(icon)) return { kind: 'file', path: icon };
  }
  const url = def?.registry?.iconUrl;
  return url && /^https?:\/\//i.test(url) ? { kind: 'url', url } : undefined;
}

type IconFormat = 'svg' | 'png';

/** The image format of icon bytes, or undefined for anything that is not an SVG or PNG. */
export function iconFormat(bytes: Uint8Array): IconFormat | undefined {
  if (
    bytes.length > 8 &&
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)
  )
    return 'png';
  const head = new TextDecoder().decode(bytes.subarray(0, 1024)).trimStart();
  return /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head) ? 'svg' : undefined;
}

/** Light and dark variants of an SVG: `currentColor` has no color in an image, so it is replaced. */
export function themedSvg(svg: string): { light: string; dark: string } | undefined {
  if (!/currentColor/i.test(svg)) return undefined;
  return {
    light: svg.replace(/currentColor/gi, LIGHT_FOREGROUND),
    dark: svg.replace(/currentColor/gi, DARK_FOREGROUND),
  };
}

/**
 * Harness icons as local files for chat tabs (#24, overview §6.3 "icon = harness icon"). Downloaded icons are
 * cached in the extension's global storage by URL, so they work offline once fetched; local files are
 * re-read when they change. Never throws: a failure means "no icon".
 */
export class HarnessIconCache {
  private readonly inFlight = new Map<string, Promise<ThemedIconFiles | undefined>>();
  private readonly warned = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly warn: (message: string) => void,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  forHarness(
    def: Pick<HarnessDefinition, 'icon' | 'registry'> | undefined,
  ): Promise<ThemedIconFiles | undefined> {
    const source = iconSource(def);
    return source ? this.forSource(source) : Promise.resolve(undefined);
  }

  forSource(source: IconSource): Promise<ThemedIconFiles | undefined> {
    const id = source.kind === 'url' ? source.url : `file:${source.path}`;
    let pending = this.inFlight.get(id);
    if (!pending) {
      pending = this.load(source).catch((err: unknown) => {
        if (!this.warned.has(id)) {
          this.warned.add(id);
          this.warn(
            `Harness icon ${source.kind === 'url' ? source.url : source.path} not used: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return undefined;
      });
      this.inFlight.set(id, pending);
      // Local files may change; downloads are cached on disk, so only a failure is retried.
      void pending.then((files) => {
        if (source.kind === 'file' || !files) this.inFlight.delete(id);
      });
    }
    return pending;
  }

  private async load(source: IconSource): Promise<ThemedIconFiles> {
    if (source.kind === 'url') {
      const key = hash(source.url);
      return (await this.existing(key)) ?? this.store(key, await this.download(source.url));
    }
    const stat = await fs.stat(source.path);
    if (!stat.isFile()) throw new Error('not a file');
    if (stat.size > MAX_ICON_BYTES) throw new Error('larger than 512 KiB');
    const key = hash(`${source.path}\0${stat.mtimeMs}\0${stat.size}`);
    return (await this.existing(key)) ?? this.store(key, await fs.readFile(source.path));
  }

  private async download(url: string): Promise<Uint8Array> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, FETCH_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > MAX_ICON_BYTES) throw new Error('larger than 512 KiB');
      return bytes;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Files written earlier for `key` (either a themed pair or a single file). */
  private async existing(key: string): Promise<ThemedIconFiles | undefined> {
    const at = (name: string) => path.join(this.dir, name);
    const has = (name: string) =>
      fs.access(at(name)).then(
        () => true,
        () => false,
      );
    if ((await has(`${key}-light.svg`)) && (await has(`${key}-dark.svg`)))
      return { light: at(`${key}-light.svg`), dark: at(`${key}-dark.svg`) };
    for (const ext of ['svg', 'png'])
      if (await has(`${key}.${ext}`))
        return { light: at(`${key}.${ext}`), dark: at(`${key}.${ext}`) };
    return undefined;
  }

  private async store(key: string, bytes: Uint8Array): Promise<ThemedIconFiles> {
    const format = iconFormat(bytes);
    if (!format) throw new Error('not an SVG or PNG image');
    await fs.mkdir(this.dir, { recursive: true });
    const themed = format === 'svg' ? themedSvg(new TextDecoder().decode(bytes)) : undefined;
    if (themed) {
      const files = {
        light: path.join(this.dir, `${key}-light.svg`),
        dark: path.join(this.dir, `${key}-dark.svg`),
      };
      await Promise.all([
        writeAtomic(files.light, themed.light),
        writeAtomic(files.dark, themed.dark),
      ]);
      return files;
    }
    const file = path.join(this.dir, `${key}.${format}`);
    await writeAtomic(file, bytes);
    return { light: file, dark: file };
  }
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

/** Writes via a temporary file, so a crash never leaves a half-written icon under its final name. */
async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}
