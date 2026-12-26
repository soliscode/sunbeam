import assert from 'node:assert/strict';
import {
  MAX_BODY,
  issueBranchName,
  issueFromElement,
  itemBlock,
  pullRequestBranchName,
  pullRequestCheckout,
  pullRequestFromElement,
  remoteFor,
  repoOfRemoteUrl,
  repoOfWebUrl,
  titleSlug,
  type GitHubPullRequest,
} from '../../src/links/githubItems';
import { parseRemotes } from '../../src/git/worktrees';

/** Shaped like the GitHub Pull Requests extension's `IssueModel` (0.188.0). */
function issueModel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 154,
    title: 'GitHub Pull Requests integration',
    body: 'Add actions.',
    html_url: 'https://github.com/soliscode/sunbeam/issues/154',
    remote: { owner: 'soliscode', repositoryName: 'sunbeam' },
    item: { number: 154, title: 'GitHub Pull Requests integration', url: 'https://github.com/x' },
    ...overrides,
  };
}

/** `GitHubRef` of the extension: ref, label, sha, repositoryCloneUrl, owner, name. */
function ref(name: string, owner: string, repo: string): Record<string, unknown> {
  return {
    ref: name,
    label: `${owner}:${name}`,
    sha: 'abc',
    owner,
    name: repo,
    repositoryCloneUrl: { owner, repositoryName: repo },
  };
}

/** Shaped like a `PRNode`: the row's element wraps the `PullRequestModel`. */
function prNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: '#7 Fix it',
    pullRequestModel: {
      ...issueModel({
        number: 7,
        title: 'Fix it',
        body: 'Fixes #1',
        html_url: 'https://github.com/soliscode/sunbeam/pull/7',
      }),
      base: ref('main', 'soliscode', 'sunbeam'),
      head: ref('fix/it', 'soliscode', 'sunbeam'),
      ...overrides,
    },
  };
}

suite('GitHub Pull Requests items (#154)', () => {
  suite('issueFromElement', () => {
    test('reads an IssueModel', () => {
      assert.deepEqual(issueFromElement(issueModel()), {
        number: 154,
        title: 'GitHub Pull Requests integration',
        body: 'Add actions.',
        url: 'https://github.com/soliscode/sunbeam/issues/154',
        repo: { owner: 'soliscode', name: 'sunbeam' },
      });
    });

    test('falls back to the raw item and the remote', () => {
      const issue = issueFromElement({
        item: { number: 3, title: 'T', url: 'https://ghe.example.com/a/b/issues/3' },
      });
      assert.deepEqual(issue?.repo, { owner: 'a', name: 'b' });
      assert.equal(issue.body, '');
      const viaRemote = issueFromElement(
        issueModel({ html_url: 'https://example.com/odd', item: undefined }),
      );
      assert.deepEqual(viaRemote?.repo, { owner: 'soliscode', name: 'sunbeam' });
    });

    test('gives undefined for folders, other shapes and throwing getters', () => {
      for (const el of [
        undefined,
        null,
        'issue',
        42,
        { label: 'My Issues' },
        { number: 0, title: 'x', html_url: 'https://github.com/a/b/issues/0' },
        { number: 1, title: '', html_url: 'https://github.com/a/b/issues/1' },
        { number: 1, title: 'x', html_url: 'not a url' },
      ])
        assert.equal(issueFromElement(el), undefined);
      const throwing = {
        get number(): number {
          throw new Error('disposed');
        },
      };
      assert.equal(issueFromElement(throwing), undefined);
    });
  });

  suite('pullRequestFromElement', () => {
    test('reads a PRNode', () => {
      const pr = pullRequestFromElement(prNode());
      assert.equal(pr?.number, 7);
      assert.equal(pr.baseRef, 'main');
      assert.deepEqual(pr.head, { ref: 'fix/it', repo: { owner: 'soliscode', name: 'sunbeam' } });
      assert.deepEqual(pr.repo, { owner: 'soliscode', name: 'sunbeam' });
    });

    test('reads the raw item when the refs are missing', () => {
      const pr = pullRequestFromElement(
        prNode({
          base: undefined,
          head: undefined,
          item: {
            base: { ref: 'dev', repo: { owner: { login: 'soliscode' }, name: 'sunbeam' } },
            head: { ref: 'feature', repo: { owner: 'someone', name: 'sunbeam' } },
          },
        }),
      );
      assert.equal(pr?.baseRef, 'dev');
      assert.deepEqual(pr.head, { ref: 'feature', repo: { owner: 'someone', name: 'sunbeam' } });
    });

    test('a head without a repository (deleted fork) is left out', () => {
      const pr = pullRequestFromElement(prNode({ head: { ref: 'x' } }));
      assert.equal(pr?.head, undefined);
    });

    test('gives undefined without a base, and for issues and folders', () => {
      assert.equal(pullRequestFromElement(prNode({ base: undefined })), undefined);
      assert.equal(pullRequestFromElement(issueModel()), undefined);
      assert.equal(pullRequestFromElement({ label: 'All Open' }), undefined);
    });
  });

  test('URLs', () => {
    assert.deepEqual(repoOfWebUrl('https://github.com/o/n/pull/3'), { owner: 'o', name: 'n' });
    assert.equal(repoOfWebUrl('https://github.com/o/n'), undefined);
    for (const url of [
      'https://github.com/o/n.git',
      'https://github.com/o/n',
      'https://user@github.com/o/n/',
      'git@github.com:o/n.git',
      'ssh://git@github.com/o/n.git',
    ])
      assert.deepEqual(repoOfRemoteUrl(url), { owner: 'o', name: 'n' }, url);
    assert.equal(repoOfRemoteUrl('/local/path'), undefined);
  });

  test('branch names', () => {
    assert.equal(
      issueBranchName({ number: 154, title: 'GitHub Pull Requests: Sunbeam actions!' }),
      'issue-154-github-pull-requests-sunbeam-actions',
    );
    assert.equal(issueBranchName({ number: 2, title: '日本語' }), 'issue-2');
    assert.equal(pullRequestBranchName({ number: 7, title: 'Café au lait' }), 'pr-7-cafe-au-lait');
    const long = titleSlug('word '.repeat(30));
    assert.ok(long.length <= 40 && !long.endsWith('-'), long);
    assert.equal(titleSlug('x'.repeat(50)), 'x'.repeat(40));
  });

  test('itemBlock quotes the description, shortened', () => {
    const issue = issueFromElement(issueModel({ body: 'Line 1\r\nLine 2' }));
    assert.ok(issue);
    assert.equal(
      itemBlock(issue),
      '#154: GitHub Pull Requests integration\nhttps://github.com/soliscode/sunbeam/issues/154\n\nLine 1\nLine 2',
    );
    assert.match(itemBlock({ ...issue, body: ' ' }), /\(No description\.\)$/);
    const long = itemBlock({ ...issue, body: 'a'.repeat(MAX_BODY + 10) });
    assert.match(long, /Description shortened/);
    assert.ok(long.length < MAX_BODY + 200);
  });

  suite('remotes and checkout', () => {
    const remotes = parseRemotes(
      [
        'origin\tgit@github.com:me/sunbeam.git (fetch)',
        'origin\tgit@github.com:me/sunbeam.git (push)',
        'upstream\thttps://github.com/soliscode/sunbeam.git (fetch)',
        'upstream\tno_push (push)',
        '',
      ].join('\n'),
    );
    const pr = (head?: GitHubPullRequest['head']): GitHubPullRequest => ({
      number: 7,
      title: 'Fix it',
      body: '',
      url: 'https://github.com/soliscode/sunbeam/pull/7',
      repo: { owner: 'soliscode', name: 'sunbeam' },
      baseRef: 'main',
      head,
    });

    test('parseRemotes and remoteFor', () => {
      assert.deepEqual(remotes, [
        { name: 'origin', url: 'git@github.com:me/sunbeam.git' },
        { name: 'upstream', url: 'https://github.com/soliscode/sunbeam.git' },
      ]);
      assert.equal(remoteFor(remotes, { owner: 'SolisCode', name: 'Sunbeam' }), 'upstream');
      assert.equal(remoteFor(remotes, { owner: 'other', name: 'sunbeam' }), undefined);
    });

    test('a head on a local remote is tracked', () => {
      const checkout = pullRequestCheckout(
        pr({ ref: 'fix/it', repo: { owner: 'me', name: 'sunbeam' } }),
        remotes,
      );
      assert.deepEqual(checkout, {
        label: 'Pull request #7 (origin/fix/it)',
        branch: 'fix/it',
        fetches: [
          { remote: 'upstream', refspec: '+refs/heads/main:refs/remotes/upstream/main' },
          { remote: 'origin', refspec: '+refs/heads/fix/it:refs/remotes/origin/fix/it' },
        ],
        startPoint: 'origin/fix/it',
        upstream: 'origin/fix/it',
        baseRef: 'upstream/main',
      });
    });

    test('a tracked head whose name is a local branch gets pr-<N>-<slug>, still tracking it', () => {
      const checkout = pullRequestCheckout(
        pr({ ref: 'fix/it', repo: { owner: 'me', name: 'sunbeam' } }),
        remotes,
        ['main', 'fix/it'],
      );
      assert.equal(checkout?.branch, 'pr-7-fix-it');
      assert.equal(checkout.upstream, 'origin/fix/it');
      assert.equal(checkout.startPoint, 'origin/fix/it');
    });

    test('a fork head (or none) is fetched as pull/<N>/head into pr-<N>-<slug>', () => {
      for (const head of [
        { ref: 'main', repo: { owner: 'stranger', name: 'sunbeam' } },
        undefined,
      ]) {
        const checkout = pullRequestCheckout(pr(head), remotes);
        assert.equal(checkout?.branch, 'pr-7-fix-it');
        assert.equal(checkout.startPoint, 'FETCH_HEAD');
        assert.equal(checkout.upstream, undefined);
        assert.deepEqual(checkout.fetches.at(-1), {
          remote: 'upstream',
          refspec: 'refs/pull/7/head',
        });
      }
    });

    test('no remote for the base repository: undefined', () => {
      assert.equal(
        pullRequestCheckout(pr(), [{ name: 'origin', url: 'git@github.com:me/x.git' }]),
        undefined,
      );
    });
  });
});
