/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { RefPoller } from '../../src/git/refPoller';

/** A repository whose refs the test sets; counts the reads and the change reports. */
function repo(initial: string | undefined, label = '/repo') {
  const r = {
    label,
    refs: initial,
    fail: false,
    reads: 0,
    changes: 0,
    read: () => {
      r.reads++;
      return r.fail ? Promise.reject(new Error('git failed')) : Promise.resolve(r.refs);
    },
    changed: () => {
      r.changes++;
    },
  };
  return r;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets the baseline reading that `add` starts settle. */
const settle = () => wait(0);

suite('Ref poll (#372)', () => {
  test('the baseline is read at once; a change reports once; no change reports nothing', async () => {
    const poller = new RefPoller(60_000);
    const r = repo('a refs/heads/main');
    poller.add(r);
    await settle();
    assert.equal(r.reads, 1, 'baseline read when added, not one interval later');
    // A change right after the repository opened (the #372 test pushes within a second) is not lost.
    r.refs = 'b refs/heads/main';
    await poller.poll();
    assert.equal(r.changes, 1, 'changed');
    await poller.poll();
    assert.equal(r.changes, 1, 'reported once');
    poller.dispose();
  });

  test('a skipped or failed reading keeps the last one and reports the failure', async () => {
    const errors: string[] = [];
    const poller = new RefPoller(60_000, (label, err) => errors.push(`${label}: ${String(err)}`));
    const r = repo('a');
    poller.add(r);
    await settle();
    r.refs = undefined; // No session in the repository: skipped.
    await poller.poll();
    r.fail = true;
    await poller.poll();
    assert.deepEqual(errors, ['/repo: Error: git failed']);
    r.fail = false;
    r.refs = 'a';
    await poller.poll();
    assert.equal(r.changes, 0, 'same refs as before the skips');
    r.refs = 'b';
    await poller.poll();
    assert.equal(r.changes, 1);
    poller.dispose();
  });

  test('without a first reading (no session yet), the first one that comes is the baseline', async () => {
    const poller = new RefPoller(60_000);
    const r = repo(undefined);
    poller.add(r);
    await settle();
    r.refs = 'a';
    await poller.poll();
    assert.equal(r.changes, 0, 'baseline');
    r.refs = 'b';
    await poller.poll();
    assert.equal(r.changes, 1);
    poller.dispose();
  });

  test('two handles for the same folder are independent; a removed one reports nothing, even mid-read', async () => {
    const poller = new RefPoller(60_000);
    let release: (v: string) => void = () => undefined;
    let first = true;
    const slow = {
      label: '/repo',
      changes: 0,
      read: () => {
        if (first) {
          first = false;
          return Promise.resolve('a');
        }
        return new Promise<string>((resolve) => (release = resolve));
      },
      changed: () => {
        slow.changes++;
      },
    };
    const r = repo('a');
    const slowHandle = poller.add(slow);
    const handle = poller.add(r);
    await settle();
    r.refs = 'b';
    const round = poller.poll();
    slowHandle.dispose();
    release('changed');
    await round;
    assert.equal(slow.changes, 0, 'removed while git ran');
    assert.equal(r.changes, 1, 'the other handle for the same folder still polls');
    handle.dispose();
    const reads = r.reads;
    await poller.poll();
    assert.equal(r.reads, reads, 'not read once removed');
    poller.dispose();
  });

  test('rounds run on the timer, one at a time, and stop when nothing is polled or on dispose', async () => {
    const poller = new RefPoller(5);
    let inFlight = 0;
    let most = 0;
    let reads = 0;
    const handle = poller.add({
      label: '/repo',
      read: async () => {
        reads++;
        inFlight++;
        most = Math.max(most, inFlight);
        await wait(20);
        inFlight--;
        return 'a';
      },
      changed: () => undefined,
    });
    await wait(150);
    assert.ok(reads >= 3, `polled on the timer (${reads})`);
    assert.ok(most <= 2, 'rounds never overlap (the baseline read may overlap the first round)');
    handle.dispose();
    await wait(40);
    const after = reads;
    await wait(60);
    assert.equal(reads, after, 'stopped once nothing is polled');
    poller.add(repo('a'));
    poller.dispose();
    const other = repo('a', '/other');
    poller.add(other);
    await wait(40);
    assert.equal(other.reads, 0, 'nothing runs after dispose');
  });
});
