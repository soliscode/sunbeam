/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { ChangePoller } from '@soliscode/sunbeam-core/util/changePoller';

/** A repository whose refs the test sets; counts the reads and the change reports. */
function repo(initial: string | undefined, label = '/repo') {
  const r = {
    label,
    refs: initial,
    wants: true,
    fail: false,
    reads: 0,
    changes: 0,
    read: () => {
      r.reads++;
      return r.fail ? Promise.reject(new Error('git failed')) : Promise.resolve(r.refs);
    },
    wanted: () => Promise.resolve(r.wants),
    changed: () => {
      r.changes++;
    },
  };
  return r;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets the baseline reading that `add` starts settle. */
const settle = () => wait(0);

suite('Change poll (#372, #379)', () => {
  test('the baseline is read at once; a change reports once; no change reports nothing', async () => {
    const poller = new ChangePoller(60_000);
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

  test('review: the baseline is read before a session works in the repository; rounds wait for one', async () => {
    const poller = new ChangePoller(60_000);
    const r = repo('a');
    r.wants = false; // Opened (startup, `capture`) before its session is added.
    poller.add(r);
    await settle();
    assert.equal(r.reads, 1, 'baseline read without a session');
    r.refs = 'b'; // Moves before the session arrives; the watcher misses it.
    await poller.poll();
    assert.equal(r.reads, 1, 'not read while no session works in it');
    r.wants = true;
    await poller.poll();
    assert.equal(
      r.changes,
      1,
      'the change made before the session came is reported, not taken as the baseline',
    );
    poller.dispose();
  });

  test('a failed or missing reading keeps the last one; errors are reported', async () => {
    const errors: string[] = [];
    const poller = new ChangePoller(60_000, (label, err) =>
      errors.push(`${label}: ${String(err)}`),
    );
    const r = repo('a');
    poller.add(r);
    await settle();
    r.refs = undefined; // The folder is gone for a moment.
    await poller.poll();
    r.fail = true;
    await poller.poll();
    assert.deepEqual(errors, ['/repo: Error: git failed']);
    r.fail = false;
    r.refs = 'a';
    await poller.poll();
    assert.equal(r.changes, 0, 'same refs as before');
    r.refs = 'b';
    await poller.poll();
    assert.equal(r.changes, 1);
    poller.dispose();
  });

  test('review: after a watcher report, the next round reports even when the refs moved back', async () => {
    const poller = new ChangePoller(60_000);
    const r = repo('a');
    const handle = poller.add(r);
    await settle();
    // The watcher reports a → b (its own refresh shows b), then misses the move back to a.
    handle.touched();
    await poller.poll();
    assert.equal(r.changes, 1, 'reconciled: the UI may show b while the refs are a');
    await poller.poll();
    assert.equal(r.changes, 1, 'once');
    // A failed round keeps the watcher's report for the next one.
    handle.touched();
    r.fail = true;
    await poller.poll();
    r.fail = false;
    await poller.poll();
    assert.equal(r.changes, 2, 'still reported after the failed round');
    poller.dispose();
  });

  test('review: one repository is never read twice at once; a removed one reports nothing, not even errors', async () => {
    const errors: string[] = [];
    const poller = new ChangePoller(60_000, (label) => errors.push(label));
    let release: (v: string) => void = () => undefined;
    let fail: (e: Error) => void = () => undefined;
    let reads = 0;
    const slow = {
      label: '/slow',
      changes: 0,
      read: () => {
        reads++;
        return new Promise<string>((resolve, reject) => {
          release = resolve;
          fail = reject;
        });
      },
      wanted: () => Promise.resolve(true),
      changed: () => {
        slow.changes++;
      },
    };
    const handle = poller.add(slow);
    // The baseline is still running when the rounds come.
    const rounds = [poller.poll(), poller.poll()];
    await settle();
    assert.equal(reads, 1, 'the rounds wait for the running read instead of starting their own');
    release('a');
    await Promise.all(rounds);
    assert.equal(slow.changes, 0);
    // Removed while git runs: neither its answer nor its failure counts.
    const round = poller.poll();
    await settle();
    handle.dispose();
    fail(new Error('the worktree was deleted'));
    await round;
    assert.deepEqual(errors, []);
    assert.equal(slow.changes, 0);
    poller.dispose();
  });

  test('two handles for the same folder are independent', async () => {
    const poller = new ChangePoller(60_000);
    const one = repo('a');
    const two = repo('a');
    const first = poller.add(one);
    poller.add(two);
    await settle();
    first.dispose();
    two.refs = 'b';
    await poller.poll();
    assert.equal(two.changes, 1, 'the other handle for the same folder still polls');
    assert.equal(one.reads, 1, 'not read once removed');
    poller.dispose();
  });

  test('rounds run on the timer, one at a time, and stop when nothing is polled or on dispose', async () => {
    const poller = new ChangePoller(5);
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
      wanted: () => Promise.resolve(true),
      changed: () => undefined,
    });
    await wait(150);
    assert.ok(reads >= 3, `polled on the timer (${reads})`);
    assert.equal(most, 1, 'never two reads at once');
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
