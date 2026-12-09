import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HarnessIconCache,
  iconFormat,
  iconSource,
  themedSvg,
} from '../../src/harness/harnessIcons';
import { type FetchLike } from '../../src/harness/registryCache';
import { LatestRequest } from '../../src/util/latest';

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M0 0h1v1z"/></svg>';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function fakeFetch(body: Uint8Array | string, status = 200): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const fn = (url: string) => {
    calls.push(url);
    return Promise.resolve({
      ok: status === 200,
      status,
      text: () => Promise.resolve(new TextDecoder().decode(bytes)),
      arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
    });
  };
  return Object.assign(fn, { calls });
}

suite('harness icons (#24)', () => {
  let dir: string;
  setup(async () => (dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soliscode-icons-'))));
  teardown(() => fs.rm(dir, { recursive: true, force: true }));

  test('source: settings URL or path first, codicon IDs fall back to the registry iconUrl', () => {
    const registry = { agentId: 'a', iconUrl: 'https://cdn.example/a.svg' };
    assert.deepEqual(iconSource({ icon: 'https://x/i.png', registry }), {
      kind: 'url',
      url: 'https://x/i.png',
    });
    assert.deepEqual(iconSource({ icon: '~/icons/a.svg' }, '/home/me'), {
      kind: 'file',
      path: path.join('/home/me', 'icons/a.svg'),
    });
    assert.deepEqual(iconSource({ icon: path.resolve('/i/a.svg') }), {
      kind: 'file',
      path: path.resolve('/i/a.svg'),
    });
    assert.deepEqual(iconSource({ icon: 'sparkle', registry }), {
      kind: 'url',
      url: 'https://cdn.example/a.svg',
    });
    assert.equal(iconSource({ icon: 'sparkle' }), undefined);
    assert.equal(iconSource({ registry: { agentId: 'a', iconUrl: 'file:///etc/x' } }), undefined);
    assert.equal(iconSource(undefined), undefined);
  });

  test('format and theming: SVG and PNG only; currentColor becomes light and dark variants', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    assert.equal(iconFormat(enc(SVG)), 'svg');
    assert.equal(iconFormat(enc(`<?xml version="1.0"?>\n<!-- x -->\n${SVG}`)), 'svg');
    assert.equal(iconFormat(PNG), 'png');
    assert.equal(iconFormat(enc('<html><svg></svg></html>')), undefined);
    const themed = themedSvg(SVG);
    assert.ok(themed);
    assert.doesNotMatch(themed.light + themed.dark, /currentColor/);
    assert.notEqual(themed.light, themed.dark);
    assert.equal(themedSvg('<svg fill="#f00"/>'), undefined);
  });

  test('a registry icon is downloaded once and reused from disk (offline) by a new cache', async () => {
    const fetch = fakeFetch(SVG);
    const def = {
      icon: 'sparkle',
      registry: { agentId: 'a', iconUrl: 'https://cdn.example/a.svg' },
    };
    const files = await new HarnessIconCache(dir, () => undefined, fetch).forHarness(def);
    assert.ok(files);
    assert.notEqual(files.light, files.dark);
    assert.match(await fs.readFile(files.dark, 'utf8'), /#C5C5C5/);
    const offline = fakeFetch('', 500);
    const again = await new HarnessIconCache(dir, () => undefined, offline).forHarness(def);
    assert.deepEqual(again, files);
    assert.deepEqual(offline.calls, [], 'no network');
    assert.deepEqual(fetch.calls, ['https://cdn.example/a.svg']);
  });

  test('failures give no icon and one warning; a local PNG is used as is', async () => {
    const warnings: string[] = [];
    const html = new HarnessIconCache(dir, (m) => warnings.push(m), fakeFetch('<html></html>'));
    assert.equal(await html.forSource({ kind: 'url', url: 'https://x/bad' }), undefined);
    assert.match(warnings[0] ?? '', /not an SVG or PNG/);
    const failing = new HarnessIconCache(dir, (m) => warnings.push(m), fakeFetch('', 404));
    assert.equal(await failing.forSource({ kind: 'url', url: 'https://x/404' }), undefined);
    assert.match(warnings[1] ?? '', /HTTP 404/);
    assert.equal(
      await failing.forSource({ kind: 'file', path: path.join(dir, 'nope.svg') }),
      undefined,
    );

    const png = path.join(dir, 'icon.png');
    await fs.writeFile(png, PNG);
    const files = await new HarnessIconCache(dir, () => undefined).forSource({
      kind: 'file',
      path: png,
    });
    assert.ok(files);
    assert.equal(files.light, files.dark);
    assert.deepEqual(new Uint8Array(await fs.readFile(files.light)), PNG);
  });
});

suite('LatestRequest', () => {
  test('only the newest request per key applies, whatever order the answers arrive in', async () => {
    const latest = new LatestRequest<object>();
    const tab = {};
    const other = {};
    let icon = 'none';
    const answer = (value: string, delayMs: number, current: () => boolean) =>
      new Promise<void>((resolve) =>
        setTimeout(() => {
          if (current()) icon = value;
          resolve();
        }, delayMs),
      );
    // Before the registry loads: the default icon, answered slowly; after: the harness icon, answered fast.
    const early = answer('default', 20, latest.begin(tab));
    const late = answer('claude', 1, latest.begin(tab));
    const otherTab = latest.begin(other);
    await Promise.all([early, late]);
    assert.equal(icon, 'claude');
    assert.equal(otherTab(), true, 'keys are independent');
  });
});
