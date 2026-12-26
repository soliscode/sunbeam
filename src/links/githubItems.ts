/**
 * GitHub Pull Requests extension integration (#154): issues and pull requests from the rows of its Issues and
 * Pull Requests views, the branch names and prompt text Sunbeam derives from them, and which local remote is
 * which GitHub repository. Pure.
 *
 * VS Code hands a `view/item/context` command the clicked row's element from `GitHub.vscode-pull-request-github`:
 * an `IssueModel` in `issues:github`, a `PRNode` (its `pullRequestModel`) in `pr:github`. Both are internal types
 * of that extension (verified against 0.188.0, docs/STATUS.md → #154), so every field is read defensively and a
 * shape that no longer fits gives undefined, never an exception.
 */

/** A GitHub repository: `owner/name`. */
export interface GitHubRepo {
  owner: string;
  name: string;
}

export interface GitHubIssue {
  number: number;
  title: string;
  /** Markdown; empty when the issue has no description. */
  body: string;
  url: string;
  repo: GitHubRepo;
}

export interface GitHubPullRequest extends GitHubIssue {
  /** The branch the pull request merges into, in `repo`. */
  baseRef: string;
  /** The pull request's branch and the repository it lives in; undefined when GitHub no longer knows them. */
  head?: { ref: string; repo: GitHubRepo } | undefined;
}

/** The longest issue or pull request description a prompt quotes; the rest is left to the URL. */
export const MAX_BODY = 20_000;

const MAX_SLUG = 40;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads `key` of an object; a getter that throws counts as missing. */
function prop(value: unknown, key: string): unknown {
  const r = record(value);
  if (!r) return undefined;
  try {
    return r[key];
  } catch {
    return undefined;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function firstStr(...values: unknown[]): string | undefined {
  for (const v of values) {
    const s = str(v);
    if (s !== undefined) return s;
  }
  return undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** `owner/name` of a GitHub web URL (`https://github.com/owner/name/issues/1`); undefined for other URLs. */
export function repoOfWebUrl(url: string): GitHubRepo | undefined {
  const m = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/(?:issues|pull)\/\d+/.exec(url);
  return m?.[1] && m[2] ? { owner: m[1], name: m[2] } : undefined;
}

/**
 * `owner/name` of a git remote URL on any GitHub host: `https://github.com/o/n(.git)`, `git@github.com:o/n.git`,
 * `ssh://git@github.com/o/n.git`. Undefined when the URL has no `owner/name` path.
 */
export function repoOfRemoteUrl(url: string): GitHubRepo | undefined {
  const trimmed = url.trim().replace(/\/+$/, '');
  const scp = /^[^@/]+@[^:/]+:([^/]+)\/([^/]+?)(?:\.git)?$/.exec(trimmed);
  const full = /^[a-z+]+:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(trimmed);
  const m = scp ?? full;
  return m?.[1] && m[2] ? { owner: m[1], name: m[2] } : undefined;
}

function sameRepo(a: GitHubRepo, b: GitHubRepo): boolean {
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase()
  );
}

/** The repository an `IssueModel` or `PullRequestModel` says it belongs to (its `remote`). */
function modelRepo(model: unknown): GitHubRepo | undefined {
  for (const remote of [prop(model, 'remote'), prop(prop(model, 'githubRepository'), 'remote')]) {
    const owner = str(prop(remote, 'owner'));
    const name = str(prop(remote, 'repositoryName'));
    if (owner && name) return { owner, name };
  }
  return undefined;
}

/** Number, title, body, URL and repository of an `IssueModel`-like object (its own fields, else its `item`). */
function issueFields(model: unknown): GitHubIssue | undefined {
  const item = prop(model, 'item');
  const number = positiveInt(prop(model, 'number')) ?? positiveInt(prop(item, 'number'));
  const title = firstStr(prop(model, 'title'), prop(item, 'title'));
  const url = firstStr(prop(model, 'html_url'), prop(item, 'url'), prop(item, 'html_url'));
  if (number === undefined || title === undefined || url === undefined) return undefined;
  const repo = repoOfWebUrl(url) ?? modelRepo(model);
  if (!repo) return undefined;
  const body = firstStr(prop(model, 'body'), prop(item, 'body')) ?? '';
  return { number, title, body, url, repo };
}

/** The issue of a row in the Issues view (`issues:github`); undefined for anything else. */
export function issueFromElement(element: unknown): GitHubIssue | undefined {
  return issueFields(element);
}

/** `ref` and repository of a `GitHubRef` (`head` / `base` of a `PullRequestModel`), or of the raw `item.head`. */
function refOf(ref: unknown): { ref: string; repo: GitHubRepo | undefined } | undefined {
  const name = str(prop(ref, 'ref'));
  if (!name) return undefined;
  const repoInfo = prop(ref, 'repo');
  const owner = firstStr(
    prop(ref, 'owner'),
    prop(prop(ref, 'repositoryCloneUrl'), 'owner'),
    prop(repoInfo, 'owner'),
    prop(prop(repoInfo, 'owner'), 'login'),
  );
  const repoName = firstStr(
    prop(ref, 'name'),
    prop(prop(ref, 'repositoryCloneUrl'), 'repositoryName'),
    prop(repoInfo, 'name'),
  );
  return { ref: name, repo: owner && repoName ? { owner, name: repoName } : undefined };
}

/**
 * The pull request of a row in the Pull Requests view (`pr:github`): a `PRNode` (its `pullRequestModel`) or a
 * `PullRequestModel` itself. Undefined for anything else, or when the base branch is unknown.
 */
export function pullRequestFromElement(element: unknown): GitHubPullRequest | undefined {
  const model = prop(element, 'pullRequestModel') ?? element;
  const fields = issueFields(model);
  if (!fields) return undefined;
  const item = prop(model, 'item');
  const base = refOf(prop(model, 'base')) ?? refOf(prop(item, 'base'));
  if (!base) return undefined;
  const head = refOf(prop(model, 'head')) ?? refOf(prop(item, 'head'));
  return {
    ...fields,
    baseRef: base.ref,
    head: head?.repo ? { ref: head.ref, repo: head.repo } : undefined,
  };
}

/** A branch-name-safe slug of a title: lowercase letters, digits and `-`, at most 40 characters. */
export function titleSlug(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length <= MAX_SLUG) return slug;
  const cut = slug.slice(0, MAX_SLUG + 1);
  const dash = cut.lastIndexOf('-');
  return (dash > 0 ? cut.slice(0, dash) : cut.slice(0, MAX_SLUG)).replace(/-+$/, '');
}

function numbered(prefix: string, number: number, title: string): string {
  const slug = titleSlug(title);
  return slug ? `${prefix}-${number}-${slug}` : `${prefix}-${number}`;
}

/** The branch Start Session for Issue suggests: `issue-<N>-<slug>`. */
export function issueBranchName(issue: Pick<GitHubIssue, 'number' | 'title'>): string {
  return numbered('issue', issue.number, issue.title);
}

/** The local branch for a pull request whose head is not on a local remote: `pr-<N>-<slug>`. */
export function pullRequestBranchName(pr: Pick<GitHubIssue, 'number' | 'title'>): string {
  return numbered('pr', pr.number, pr.title);
}

function quotedBody(body: string): string {
  const text = body.replace(/\r\n/g, '\n').trim();
  if (!text) return '(No description.)';
  return text.length > MAX_BODY
    ? `${text.slice(0, MAX_BODY).trimEnd()}\n\n(Description shortened; read the rest at the URL.)`
    : text;
}

/** `{{issue}}` / `{{pullRequest}}`: number and title, URL, then the description. */
export function itemBlock(item: GitHubIssue): string {
  return `#${item.number}: ${item.title}\n${item.url}\n\n${quotedBody(item.body)}`;
}

/** The first remote that is `repo`; `origin` wins when several are. */
export function remoteFor(
  remotes: readonly { name: string; url: string }[],
  repo: GitHubRepo,
): string | undefined {
  const matching = remotes.filter((r) => {
    const of = repoOfRemoteUrl(r.url);
    return of !== undefined && sameRepo(of, repo);
  });
  return (matching.find((r) => r.name === 'origin') ?? matching[0])?.name;
}

/** How a pull request is checked out into a new worktree (New Session form, #154). */
export interface PullRequestCheckout {
  /** Shown as the form's Source choice. */
  label: string;
  /** The local branch to create. */
  branch: string;
  /** Fetched first (in order); the last one's tip is the new branch's start. */
  fetches: { remote: string; refspec: string }[];
  /** The new branch's start: a ref, or `FETCH_HEAD` (the last fetch). */
  startPoint: string;
  /** Set as the new branch's upstream (`<remote>/<branch>`), so commits can be pushed to the pull request. */
  upstream?: string | undefined;
  /** The session's base (the pull request's base branch on its remote), e.g. `upstream/main`. */
  baseRef: string;
}

/**
 * How to check `pr` out in a repository with `remotes` and `localBranches`. The head branch is tracked when a remote
 * is its repository (a same-repository pull request, or one from a fork the user added as a remote): a new local
 * branch of the same name, or `pr-<N>-<slug>` when that name is taken (the author's own branch). Otherwise
 * `pull/<N>/head` of the base repository goes into a new `pr-<N>-<slug>` branch. Undefined when no remote is the
 * base repository.
 */
export function pullRequestCheckout(
  pr: GitHubPullRequest,
  remotes: readonly { name: string; url: string }[],
  localBranches: readonly string[] = [],
): PullRequestCheckout | undefined {
  const baseRemote = remoteFor(remotes, pr.repo);
  if (!baseRemote) return undefined;
  const baseRef = `${baseRemote}/${pr.baseRef}`;
  const baseFetch = {
    remote: baseRemote,
    refspec: `+refs/heads/${pr.baseRef}:refs/remotes/${baseRef}`,
  };
  const headRemote = pr.head ? remoteFor(remotes, pr.head.repo) : undefined;
  if (pr.head && headRemote) {
    const upstream = `${headRemote}/${pr.head.ref}`;
    return {
      label: `Pull request #${pr.number} (${upstream})`,
      branch: localBranches.includes(pr.head.ref) ? pullRequestBranchName(pr) : pr.head.ref,
      fetches: [
        baseFetch,
        { remote: headRemote, refspec: `+refs/heads/${pr.head.ref}:refs/remotes/${upstream}` },
      ],
      startPoint: upstream,
      upstream,
      baseRef,
    };
  }
  return {
    label: `Pull request #${pr.number} (${baseRemote} pull/${pr.number}/head)`,
    branch: pullRequestBranchName(pr),
    fetches: [baseFetch, { remote: baseRemote, refspec: `refs/pull/${pr.number}/head` }],
    startPoint: 'FETCH_HEAD',
    baseRef,
  };
}
