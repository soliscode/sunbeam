/**
 * Mocha root hook for the unit tests (#196): after the whole run, names the handles (sockets, servers, child
 * processes, timers…) that tests left open. Such a handle keeps Node alive, so without `--exit` mocha would never
 * finish; with `--exit` the run ends anyway and this report shows what leaked. Loaded with `--require`.
 */

/** How long the report waits for handles that are already closing (a socket's close callback, a child's exit). */
const SETTLE_MS = 1000;

/** Resource types open before any test ran (mocha's own stdout/stderr pipes, for example). */
const baseline = process.getActiveResourcesInfo();

/** Resources open now that were not open at load time (one entry per extra instance). */
function leaked(): string[] {
  const left = [...baseline];
  const extra: string[] = [];
  for (const type of process.getActiveResourcesInfo()) {
    const i = left.indexOf(type);
    if (i >= 0) left.splice(i, 1);
    else extra.push(type);
  }
  return extra;
}

/** What a handle is, beyond its type: a socket's peer, a server's address, a child's command. */
function describe(handle: unknown): string {
  const name = (handle as { constructor?: { name?: string } }).constructor?.name ?? typeof handle;
  const h = handle as {
    remoteAddress?: string;
    remotePort?: number;
    spawnfile?: string;
    pid?: number;
    address?: () => unknown;
  };
  if (h.spawnfile !== undefined) return `${name} ${h.spawnfile} (pid ${String(h.pid)})`;
  if (h.remoteAddress !== undefined) return `${name} → ${h.remoteAddress}:${String(h.remotePort)}`;
  if (typeof h.address === 'function') {
    try {
      const address = h.address() as { address?: string; port?: number } | null;
      if (address?.address !== undefined)
        return `${name} on ${address.address}:${String(address.port)}`;
    } catch {
      // Not listening (or closed); the type alone has to do.
    }
  }
  return name;
}

export const mochaHooks = {
  async afterAll(this: Mocha.Context): Promise<void> {
    this.timeout(SETTLE_MS * 5);
    // Mocha's own hook timer is not listed (checked: N leaked timers report as N). The settle wait is unref'd.
    const deadline = Date.now() + SETTLE_MS;
    let extra = leaked();
    while (extra.length && Date.now() < deadline) {
      await new Promise<void>((r) => setTimeout(r, 50).unref());
      extra = leaked();
    }
    if (!extra.length) return;
    // `_getActiveHandles` is undocumented, but it is the only way to name a handle (types alone say little).
    const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })
      ._getActiveHandles?.()
      .map(describe)
      .filter((d) => !/^(WriteStream|ReadStream|Pipe|TTY)/.test(d));
    process.stderr.write(
      `\nOpen handles after the unit tests (a test did not clean up; #196): ${extra.join(', ')}\n` +
        (handles?.length ? handles.map((d) => `  - ${d}\n`).join('') : ''),
    );
  },
};
