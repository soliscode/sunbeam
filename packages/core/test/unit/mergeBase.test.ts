/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import {
  commonDirOf,
  parseUntracked,
  parseUpstream,
  resolveMergeBase,
  scmStatus,
  shownBase,
  type MergeBaseOps,
} from '@soliscode/sunbeam-core/git/mergeBase';

function ops(options: {
  branch?: string;
  head?: string;
  upstream?: string;
  refs?: string[];
  mergeBases?: Record<string, string>;
}): MergeBaseOps {
  const refs = new Set(options.refs ?? []);
  return {
    currentBranch: () => options.branch,
    head: () => options.head,
    upstream: () => options.upstream,
    refExists: (ref) => Promise.resolve(refs.has(ref)),
    mergeBase: (a) => Promise.resolve(options.mergeBases?.[a]),
    defaultBranch: () =>
      Promise.resolve(['origin/HEAD', 'main', 'master'].find((r) => refs.has(r))),
  };
}

suite('merge-base resolution (overview §7)', () => {
  test('merge-base of baseRef and HEAD', async () => {
    const r = await resolveMergeBase(
      { baseRef: 'main', startCommit: 's0' },
      ops({ branch: 'feature', head: 'h', refs: ['main', 's0'], mergeBases: { main: 'mb1' } }),
    );
    assert.deepEqual(r, { sha: 'mb1', source: 'merge-base', against: 'main' });
  });

  test('working directly on the base branch: merge-base with the upstream, else HEAD; never the start commit (#107)', async () => {
    assert.deepEqual(
      await resolveMergeBase(
        { baseRef: 'main', startCommit: 's0' },
        ops({
          branch: 'main',
          head: 'h',
          upstream: 'origin/main',
          refs: ['main', 'origin/main', 's0'],
          mergeBases: { 'origin/main': 'pushed' },
        }),
      ),
      { sha: 'pushed', source: 'upstream', against: 'origin/main' },
      'unpushed commits and the working tree',
    );
    assert.deepEqual(
      await resolveMergeBase(
        { baseRef: 'main', startCommit: 's0' },
        ops({ branch: 'main', head: 'h', refs: ['main', 's0'] }),
      ),
      { sha: 'h', source: 'head' },
      'no upstream: uncommitted changes only',
    );
    assert.deepEqual(
      await resolveMergeBase(
        { baseRef: 'main', startCommit: 's0' },
        ops({ branch: 'main', head: 'h', upstream: 'origin/gone', refs: ['main', 's0'] }),
      ),
      { sha: 'h', source: 'head' },
      'the upstream branch no longer exists',
    );
    assert.deepEqual(
      await resolveMergeBase(
        { baseRef: 'main', startCommit: 's0' },
        ops({
          branch: 'feature',
          head: 'h',
          upstream: 'origin/feature',
          refs: ['main', 'origin/feature'],
          mergeBases: { main: 'mb1', 'origin/feature': 'pushed' },
        }),
      ),
      { sha: 'mb1', source: 'merge-base', against: 'main' },
      'other branches still compare with the base, not their upstream',
    );
  });

  test('deleted base → default branch (origin/HEAD, main, master) → start commit → HEAD', async () => {
    assert.deepEqual(
      await resolveMergeBase(
        { baseRef: 'gone', startCommit: 's0' },
        ops({
          branch: 'feature',
          head: 'h',
          refs: ['origin/HEAD', 'main', 's0'],
          mergeBases: { 'origin/HEAD': 'mb2' },
        }),
      ),
      { sha: 'mb2', source: 'default-branch', against: 'origin/HEAD' },
    );
    assert.deepEqual(
      await resolveMergeBase(
        { baseRef: 'gone', startCommit: 's0' },
        ops({
          branch: 'feature',
          head: 'h',
          refs: ['master', 's0'],
          mergeBases: { master: 'mb3' },
        }),
      ),
      { sha: 'mb3', source: 'default-branch', against: 'master' },
    );
    assert.deepEqual(
      await resolveMergeBase(
        { baseRef: 'gone', startCommit: 's0' },
        ops({ branch: 'feature', head: 'h', refs: ['s0'] }),
      ),
      { sha: 's0', source: 'start-commit' },
    );
    assert.deepEqual(await resolveMergeBase({}, ops({ branch: 'feature', head: 'h' })), {
      sha: 'h',
      source: 'head',
    });
    assert.equal(await resolveMergeBase({}, ops({})), undefined, 'no repository state at all');
  });

  test('on the default branch itself there is no default-branch merge-base', async () => {
    assert.deepEqual(
      await resolveMergeBase(
        { startCommit: 's0' },
        ops({ branch: 'main', head: 'h', refs: ['main', 's0'], mergeBases: { main: 'h' } }),
      ),
      { sha: 's0', source: 'start-commit' },
    );
  });

  test('shown base: the ref the merge-base used, else the recorded base while on it (#44)', () => {
    const viaMain = { sha: 's', source: 'default-branch' as const, against: 'main' };
    assert.equal(shownBase('gone-branch', 'feature', viaMain), 'main', 'deleted base → default');
    assert.equal(
      shownBase('main', 'feature', { sha: 's', source: 'merge-base', against: 'main' }),
      'main',
    );
    assert.equal(shownBase('main', 'main', { sha: 's', source: 'head' }), 'main', 'on the base');
    assert.equal(
      shownBase('main', 'main', { sha: 's', source: 'upstream', against: 'origin/main' }),
      'origin/main',
      'on the base with an upstream (#107)',
    );
    assert.equal(shownBase('gone-branch', 'main', { sha: 's', source: 'head' }), undefined);
    assert.equal(shownBase(undefined, 'feature', undefined), undefined);
  });

  test('Source Control letter from staged and unstaged status (#41)', () => {
    assert.equal(scmStatus(undefined, undefined), undefined, 'clean');
    assert.equal(scmStatus(undefined, 'M'), 'M', 'unstaged edit');
    assert.equal(scmStatus('M', undefined), 'M', 'staged edit');
    assert.equal(scmStatus(undefined, 'U'), 'U', 'untracked');
    assert.equal(scmStatus('A', 'M'), 'A', 'staged new file edited again');
    assert.equal(scmStatus('R', 'M'), 'R', 'staged rename edited again');
    assert.equal(scmStatus('M', 'D'), 'D', 'deleted after a staged edit');
    assert.equal(scmStatus('D', undefined), 'D', 'staged deletion');
  });

  test('untracked files from `git ls-files -z --others` (#109)', () => {
    assert.deepEqual(parseUntracked('', '/r'), [], 'none');
    assert.deepEqual(
      parseUntracked('new.txt\0dir/with space "q".txt\0nested-repo/\0', '/r'),
      ['/r/new.txt', '/r/dir/with space "q".txt', '/r/nested-repo'],
      'NUL-separated, unquoted, relative to the root; an embedded repository loses its slash',
    );
  });

  test('upstream from `git rev-parse @{upstream} --abbrev-ref @{upstream}` (#170)', () => {
    const sha = 'a'.repeat(40);
    assert.deepEqual(
      parseUpstream(`${sha}\norigin/main\n`),
      { name: 'origin/main', sha },
      'remote',
    );
    assert.deepEqual(parseUpstream(`${sha}\nother\n`), { name: 'other', sha }, 'local upstream');
    assert.equal(parseUpstream(''), undefined, 'none');
    assert.equal(parseUpstream(`${sha}\n`), undefined, 'no name');
    assert.equal(parseUpstream('@{upstream}\norigin/main\n'), undefined, 'not a sha');
  });

  test('common git dir of a repository or linked worktree (#170)', () => {
    // Built with `path.resolve`: on Windows the results are drive-qualified with backslashes.
    const gitDir = path.resolve('/r/.git');
    const worktreeGitDir = path.join(gitDir, 'worktrees', 'w');
    const absolute = path.resolve('/abs/.git');
    assert.equal(commonDirOf(gitDir, undefined), gitDir, 'main repository');
    assert.equal(commonDirOf(worktreeGitDir, '../..\n'), gitDir, 'relative commondir');
    assert.equal(commonDirOf(worktreeGitDir, `${absolute}\n`), absolute, 'absolute commondir');
  });
});
