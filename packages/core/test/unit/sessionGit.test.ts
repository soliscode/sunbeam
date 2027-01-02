/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitCli } from '@soliscode/sunbeam-core/git/cli/gitCli';
import { logCommits } from '@soliscode/sunbeam-core/git/log';
import { isInside } from '@soliscode/sunbeam-core/git/paths';
import { type GitProvider, type GitRepository } from '@soliscode/sunbeam-core/git/GitProvider';
import { SessionGitService, sessionWorksIn } from '@soliscode/sunbeam-core/git/SessionGitService';
import { SessionStore } from '@soliscode/sunbeam-core/model/SessionStore';
import { type SessionRecord } from '@soliscode/sunbeam-core/model/types';
import { Emitter } from '@soliscode/sunbeam-core/util/emitter';
import { WorktreeService } from '@soliscode/sunbeam-core/git/WorktreeService';
import { MemoryLogger, waitFor } from '../../../../test/support/fakes';
import { commitFile, git } from '../../../../test/support/gitRepo';

const HEAD = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);

function record(id: string, cwd: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  const at = '2026-01-01T00:00:00.000Z';
  return {
    id,
    harnessId: 'h',
    cwd,
    additionalDirectories: [],
    archived: false,
    createdAt: at,
    lastSeenAt: at,
    ...extra,
  };
}

/** A repository whose state and answers the test sets; anything not set is refused, as git would. */
function fakeRepo(root: string, over: Partial<GitRepository> = {}): GitRepository {
  const refuse = () => Promise.reject(new Error('refused'));
  return {
    root,
    head: { branch: 'main', commit: HEAD },
    upstream: undefined,
    changes: { staged: [], unstaged: [] },
    commitOf: refuse,
    remoteBranches: refuse,
    mergeBase: refuse,
    log: refuse,
    changesSince: () => Promise.resolve([]),
    diff: refuse,
    show: refuse,
    ...over,
  };
}

class FakeProvider implements GitProvider {
  readonly state = new Emitter<GitRepository>();
  readonly refs = new Emitter<GitRepository>();
  readonly onDidChangeState = this.state.event;
  readonly onDidChangeRefs = this.refs.event;
  git: GitCli | undefined;
  usable = true;
  constructor(public repo: GitRepository | undefined) {}
  available = () => Promise.resolve(this.usable);
  repository = (dir: string) =>
    Promise.resolve(this.repo && dir.startsWith(this.repo.root) ? this.repo : undefined);
  cli = () => Promise.resolve(this.git);
}

suite('SessionGitService on a host without VS Code (#410)', () => {
  let dir: string;
  let store: SessionStore;
  let provider: FakeProvider;
  let service: SessionGitService;

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-session-git-')));
    store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
    provider = new FakeProvider(fakeRepo(dir));
    service = new SessionGitService(store, provider, new MemoryLogger());
    store.addSession(record('s', dir, { baseRef: 'main' }), { connected: false });
  });

  teardown(async () => {
    service.dispose();
    store.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("without a git CLI the upstream and the untracked files come from the host's state", async () => {
    provider.repo = fakeRepo(dir, {
      upstream: { name: 'origin/main', version: '1' },
      commitOf: () => Promise.resolve(PUSHED),
      mergeBase: (a) =>
        a === 'origin/main' ? Promise.resolve(PUSHED) : Promise.reject(new Error(a)),
      changesSince: () => Promise.resolve([{ path: path.join(dir, 'b.txt'), status: 'M' }]),
      changes: {
        staged: [{ path: path.join(dir, 'staged.txt'), status: 'A' }],
        unstaged: [
          { path: path.join(dir, 'b.txt'), status: 'U' },
          { path: path.join(dir, 'a.txt'), status: 'U' },
          { path: path.join(dir, 'edited.txt'), status: 'M' },
        ],
      },
    });
    assert.deepEqual(await service.mergeBase('s'), {
      sha: PUSHED,
      source: 'upstream',
      against: 'origin/main',
    });
    assert.deepEqual(
      (await service.branchChanges('s'))?.map((c) => [path.basename(c.path), c.status]),
      [
        ['a.txt', 'U'],
        ['b.txt', 'M'],
      ],
      'sorted, each file once, edits that git did not report left out',
    );
  });

  test('a git CLI that cannot start falls back too; one that finds no upstream does not', async () => {
    const upstream = { name: 'origin/main', version: '1' };
    const answers = {
      upstream,
      commitOf: () => Promise.resolve(PUSHED),
      mergeBase: () => Promise.resolve(PUSHED),
    };
    provider.git = new GitCli(path.join(dir, 'no-such-git'));
    provider.repo = fakeRepo(dir, answers);
    assert.equal((await service.mergeBase('s'))?.source, 'upstream');

    git(dir, 'init', '-q', '-b', 'main');
    provider.git = new GitCli('git');
    assert.deepEqual(await service.mergeBase('s'), { sha: HEAD, source: 'head' });
  });

  test('the default branch keeps the name origin/HEAD when its branch cannot be found', async () => {
    store.addSession(record('gone', dir, { baseRef: 'deleted' }), { connected: false });
    const answers = {
      head: { branch: 'work', commit: HEAD },
      commitOf: (ref: string) =>
        ref === 'origin/HEAD' ? Promise.resolve(PUSHED) : Promise.reject(new Error(ref)),
      mergeBase: () => Promise.resolve(PUSHED),
    };
    provider.repo = fakeRepo(dir, answers);
    assert.equal((await service.branchInfo('gone'))?.baseRef, 'origin/HEAD');

    provider.repo = fakeRepo(dir, {
      ...answers,
      remoteBranches: () =>
        Promise.resolve([
          { name: 'origin/HEAD', commit: PUSHED },
          { name: 'origin/old', commit: HEAD },
          { name: 'origin/trunk', commit: PUSHED },
        ]),
    });
    // The event comes after the cached merge-base is dropped: a listener gets the new answer at once.
    const asked = new Promise<string | undefined>((resolve, reject) => {
      service.onDidChangeRefs(() => {
        service.branchInfo('gone').then((info) => {
          resolve(info?.baseRef);
        }, reject);
      });
    });
    provider.refs.fire(provider.repo);
    assert.equal(await asked, 'origin/trunk');
  });

  test('a ref change reports the root first, then refreshes the sessions in that repository only', async () => {
    const other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-other-')));
    try {
      store.addSession(record('elsewhere', other), { connected: false });
      // The events of adding the sessions come first.
      await waitFor(() => store.get('s')?.branch === 'main', 2000, 'the first branch');
      await new Promise((r) => setTimeout(r, 30));
      const events: string[] = [];
      service.onDidChangeRefs((root) => events.push(`refs ${root}`));
      const changed = new Promise<void>((resolve) => {
        store.onDidChangeSession((c) => {
          if (c.keys.includes('branch')) {
            events.push(`branch ${c.sessionId}`);
            resolve();
          }
        });
      });
      const repo = fakeRepo(dir, { head: { branch: 'renamed', commit: HEAD } });
      provider.repo = repo;
      provider.refs.fire(repo);
      await changed;
      assert.deepEqual(events, [`refs ${dir}`, 'branch s']);
      assert.equal(store.get('s')?.branch, 'renamed');
      assert.equal(store.get('elsewhere')?.branch, undefined);
      assert.equal(await sessionWorksIn(store, other), true);
      assert.equal(await sessionWorksIn(store, path.join(other, 'below')), false);
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  test('without git nothing has a repository; worktree roots are recognized by their `.git` entry', async () => {
    provider.repo = undefined;
    provider.usable = false;
    assert.equal(await service.branchInfo('s'), undefined);
    assert.equal(await service.mergeBase('s'), undefined);
    assert.equal(await service.branchChanges('s'), undefined);
    assert.equal(await service.workingChanges('s'), undefined);
    assert.equal(await service.branchCommits('s'), undefined);
    assert.equal(await service.fileChange(path.join(dir, 'a.txt')), undefined);
    assert.equal(await service.existsAt(path.join(dir, 'a.txt'), 'HEAD'), false);
    assert.equal(await service.snapshotText(dir, HEAD, path.join(dir, 'a.txt')), '');
    assert.deepEqual(await service.capture(dir), {});
    assert.equal(await service.isWorktreeRoot(dir), false);
    await fs.mkdir(path.join(dir, '.git'));
    assert.equal(await service.isWorktreeRoot(dir), true);
  });

  test('queries git refuses answer as empty, not as errors', async () => {
    const file = path.join(dir, 'a.txt');
    await fs.writeFile(file, 'text\n');
    store.addSession(record('branch', dir, { baseRef: 'gone', startCommit: PUSHED }), {
      connected: false,
    });
    provider.repo = fakeRepo(dir, {
      head: { branch: 'work', commit: HEAD },
      commitOf: (ref) => (ref === PUSHED ? Promise.resolve(ref) : Promise.reject(new Error(ref))),
    });
    assert.deepEqual(await service.mergeBase('branch'), { sha: PUSHED, source: 'start-commit' });
    assert.deepEqual(await service.branchCommits('branch'), [], 'log failed');
    assert.equal(await service.fileChange(file), undefined, 'diff failed');
    provider.repo = fakeRepo(dir, { head: {} });
    assert.deepEqual(await service.fileChange(file), { content: 'text\n' }, 'no commits yet');
  });
});

suite('Git helpers of the core (#410)', () => {
  test('a folder whose name starts with two dots is inside its parent', () => {
    const root = path.resolve('/r');
    assert.equal(isInside(root, root), true);
    assert.equal(isInside(root, path.join(root, '..wt', 'a')), true);
    assert.equal(isInside(root, path.resolve('/r2')), false);
    assert.equal(isInside(root, path.dirname(root)), false);
  });

  test('commits of a range: newest first, whole messages, at most `max`', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-log-'));
    try {
      git(dir, 'init', '-q', '-b', 'main');
      const first = commitFile(dir, 'a.txt', '1\n', 'one');
      const second = commitFile(dir, 'a.txt', '2\n', 'two\n\nbody\n\nend');
      const third = commitFile(dir, 'a.txt', '3\n', 'three');
      const cli = new GitCli('git');
      const all = await logCommits(cli, dir, `${first}..HEAD`, 10);
      assert.deepEqual(
        all.map((c) => [c.sha, c.message, c.authorName]),
        [
          [third, 'three', 'Test'],
          [second, 'two\n\nbody\n\nend', 'Test'],
        ],
      );
      const age = Date.now() - (all[0]?.authorDate?.getTime() ?? 0);
      assert.ok(age >= 0 && age < 60_000, `the author date: ${age} ms ago`);
      assert.deepEqual(
        (await logCommits(cli, dir, `${first}..HEAD`, 1)).map((c) => c.sha),
        [third],
      );
      assert.deepEqual(await logCommits(cli, dir, 'HEAD..HEAD', 10), []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

suite('WorktreeService on a GitProvider (#410)', () => {
  let base: string;
  let repo: string;
  let provider: FakeProvider;
  let worktrees: WorktreeService;
  let tip: string;

  setup(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-worktrees-')));
    repo = path.join(base, 'repo');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    tip = commitFile(repo, 'a.txt', '1\n', 'one');
    git(base, 'clone', '-q', '--bare', repo, 'remote.git');
    git(repo, 'remote', 'add', 'origin', path.join(base, 'remote.git'));
    provider = new FakeProvider(fakeRepo(repo));
    provider.git = new GitCli('git');
    worktrees = new WorktreeService(provider, new MemoryLogger());
  });

  teardown(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  const pullRequest = (name: string) => ({
    repoRoot: repo,
    branch: name,
    source: `refs/sunbeam/${name}`,
    path: path.join(base, name),
    fetches: [{ remote: 'origin', refspec: `+refs/heads/main:refs/sunbeam/${name}` }],
  });
  const refs = () => git(repo, 'for-each-ref', '--format=%(refname)').split('\n');

  test('fetches and worktrees go through the host when it has them, with the same arguments', async () => {
    const calls: unknown[][] = [];
    provider.repo = fakeRepo(repo, {
      fetch: (remote, refspec) => {
        calls.push(['fetch', remote, refspec]);
        git(repo, 'fetch', '-q', remote, refspec);
        return Promise.resolve();
      },
      createWorktree: (o) => {
        calls.push(['create', o]);
        git(repo, 'worktree', 'add', '-q', '-b', o.branch, o.path, o.source);
        return Promise.resolve();
      },
      deleteWorktree: (target, o) => {
        calls.push(['delete', target, o]);
        git(repo, 'worktree', 'remove', target);
        return Promise.resolve();
      },
    });
    const made = await worktrees.create(pullRequest('pr-1'));
    assert.deepEqual(made, {
      path: path.join(base, 'pr-1'),
      branch: 'pr-1',
      repoRoot: repo,
      startCommit: tip,
    });
    await worktrees.remove(
      record('s', made.path, { createdWorktree: made.path, worktreeRepo: repo }),
      { force: false },
    );
    assert.deepEqual(calls, [
      ['fetch', 'origin', '+refs/heads/main:refs/sunbeam/pr-1'],
      ['create', { path: made.path, branch: 'pr-1', source: 'refs/sunbeam/pr-1' }],
      ['delete', made.path, { force: false }],
    ]);
    assert.ok(!refs().includes('refs/sunbeam/pr-1'), 'the scratch ref is gone');
  });

  test('without them the git CLI does both, and a rollback removes the worktree and its branch', async () => {
    const made = await worktrees.create(pullRequest('pr-2'));
    assert.equal(made.startCommit, tip);
    assert.ok(refs().includes('refs/heads/pr-2'));
    await worktrees.rollBackNew({
      createdWorktree: made.path,
      createdBranch: 'pr-2',
      worktreeRepo: repo,
      startCommit: tip,
    });
    await assert.rejects(fs.stat(made.path), 'the folder is gone');
    assert.deepEqual(
      refs().filter((r) => r.includes('pr-2')),
      [],
    );
  });

  test("a failed host fetch reports git's words and is not retried with the CLI", async () => {
    provider.repo = fakeRepo(repo, {
      fetch: () => Promise.reject(new Error("fatal: couldn't find remote ref nope")),
    });
    await assert.rejects(worktrees.create(pullRequest('pr-3')), {
      message: "Fetching from origin failed: fatal: couldn't find remote ref nope",
    });
    assert.deepEqual(
      refs().filter((r) => r.includes('pr-3')),
      [],
      'neither fetched nor created',
    );
  });

  test('without git there is no repository information and creating says why', async () => {
    provider.git = undefined;
    assert.equal(await worktrees.repoInfo(repo), undefined);
    assert.deepEqual(await worktrees.remotes(repo), []);
    assert.equal(await worktrees.commonDir(repo), undefined);
    await assert.rejects(worktrees.create(pullRequest('pr-4')), /Git is not available/);
  });
});
