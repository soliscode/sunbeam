/**
 * Image data for the chat webviews (#59). Chat items are compared as JSON on every update, so they carry only a
 * short key per image; each panel sends an image's data once (`images` message). Keys follow the content block
 * objects in the store (by identity), and the registry holds them weakly: images leave memory with their session.
 */
import { imageDataUri } from './webview/images';

/** Dead references are swept after this many new keys. */
const SWEEP_EVERY = 64;

export class ImageRegistry {
  /** Block → key; '' for blocks that are not acceptable images (checked once, the data can be large). */
  private readonly keys = new WeakMap<object, string>();
  private readonly blocks = new Map<string, WeakRef<Record<string, unknown>>>();
  private seq = 0;

  /** The key of an image block with valid data of an accepted type; undefined otherwise. */
  key(block: Record<string, unknown>): string | undefined {
    const known = this.keys.get(block);
    if (known !== undefined) return known || undefined;
    const { data, mimeType } = block;
    const ok =
      typeof data === 'string' && typeof mimeType === 'string' && !!imageDataUri(mimeType, data);
    if (!ok) {
      this.keys.set(block, '');
      return undefined;
    }
    const key = `img${++this.seq}`;
    this.keys.set(block, key);
    this.blocks.set(key, new WeakRef(block));
    if (this.seq % SWEEP_EVERY === 0) this.sweep();
    return key;
  }

  /** The image behind a key, while its block is alive. */
  get(key: string): { mimeType: string; data: string } | undefined {
    const block = this.blocks.get(key)?.deref();
    if (!block) {
      this.blocks.delete(key);
      return undefined;
    }
    return { mimeType: String(block['mimeType']).toLowerCase(), data: String(block['data']) };
  }

  private sweep(): void {
    for (const [key, ref] of this.blocks) if (!ref.deref()) this.blocks.delete(key);
  }
}
