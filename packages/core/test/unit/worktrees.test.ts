/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  branchNameProblem,
  countStatusLines,
  defaultBranchName,
  fetchFailure,
  parseAheadBehind,
  parseWorktreeList,
  worktreePath,
} from '@soliscode/sunbeam-core/git/worktrees';

suite('Worktree helpers', () => {
  test('default branch name: agent/<harness>-<yyyyMMdd-HHmm>', () => {
    assert.equal(
      defaultBranchName('claude-agent', new Date(2026, 11, 8, 9, 5)),
      'agent/claude-agent-20261208-0905',
    );
    assert.equal(
      defaultBranchName('My Harness!', new Date(2026, 0, 2, 13, 0)),
      'agent/my-harness-20260102-1300',
    );
  });

  test('branch name validation', () => {
    assert.equal(branchNameProblem('agent/codex-1'), undefined);
    for (const bad of [
      '',
      ' x',
      'a b',
      'a..b',
      'a~1',
      'a^',
      'a:b',
      'a?',
      'a*',
      'a[',
      'a\\b',
      '-x',
      '/x',
      'x/',
      'a//b',
      'x.',
      'a/.hidden',
      'x.lock',
      '@',
      'a@{1}',
      'a\u0001b',
    ]) {
      assert.ok(branchNameProblem(bad), `rejects ${JSON.stringify(bad)}`);
    }
  });

  test('worktree path from the location template', () => {
    assert.equal(
      worktreePath('${repoParent}/${repoName}.worktrees', '/src/app', 'agent/codex-1', '/home/u'),
      '/src/app.worktrees/agent-codex-1',
    );
    assert.equal(
      worktreePath('', '/src/app', 'b', '/home/u'),
      '/src/app.worktrees/b',
      'empty = default',
    );
    assert.equal(worktreePath('${userHome}/wt', '/src/app', 'b', '/home/u'), '/home/u/wt/b');
    assert.equal(
      worktreePath('.worktrees', '/src/app', 'b', '/home/u'),
      '/src/app/.worktrees/b',
      'relative to repo',
    );
  });

  test('parses git worktree list --porcelain', () => {
    const out = [
      'worktree /src/app',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /src/app.worktrees/feature',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/agent/feature',
      '',
      'worktree /tmp/detached',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n');
    const entries = parseWorktreeList(out);
    assert.equal(entries.length, 3);
    assert.deepEqual(entries[1], {
      path: '/src/app.worktrees/feature',
      head: '2222222222222222222222222222222222222222',
      branch: 'agent/feature',
      bare: false,
      detached: false,
      prunable: false,
    });
    assert.equal(entries[2]?.detached, true);
    assert.equal(entries[2].prunable, true);
    assert.equal(entries[2].branch, undefined);
  });

  test('status line count and ahead/behind', () => {
    assert.equal(countStatusLines(' M a.txt\n?? b.txt\n'), 2);
    assert.equal(countStatusLines(''), 0);
    assert.deepEqual(parseAheadBehind('1\t3\n'), { behind: 1, ahead: 3 });
    assert.equal(parseAheadBehind('garbage'), undefined);
  });

  test('fetchFailure names the sign-in cause (review)', () => {
    assert.equal(
      fetchFailure('origin', 'fatal: bad ref', 'cli'),
      'Fetching from origin failed: fatal: bad ref',
    );
    const message =
      "Command failed\nfatal: could not read Username for 'https://github.com': terminal prompts disabled";
    const auth = fetchFailure('origin', message, 'cli');
    assert.match(auth, /^Fetching from origin needs a sign-in/);
    assert.match(auth, /gh auth setup-git/);
    // The Git extension asks for credentials itself: its error is reported as is (review).
    assert.equal(
      fetchFailure('origin', message, 'extension'),
      `Fetching from origin failed: ${message}`,
    );
  });
});
