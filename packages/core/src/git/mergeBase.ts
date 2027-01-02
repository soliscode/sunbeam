/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';

/** Git operations the resolution needs, for one working directory. */
export interface MergeBaseOps {
  /** Current branch name, undefined when detached. */
  currentBranch(): string | undefined;
  /** HEAD commit sha. */
  head(): string | undefined;
  /** The current branch's upstream ref (e.g. `origin/main`), undefined without one. */
  upstream(): string | undefined;
  refExists(ref: string): Promise<boolean>;
  mergeBase(ref1: string, ref2: string): Promise<string | undefined>;
  /** Repo default branch: `origin/HEAD`, else `main`, else `master` (first that exists). */
  defaultBranch(): Promise<string | undefined>;
}

type MergeBaseSource = 'merge-base' | 'upstream' | 'start-commit' | 'default-branch' | 'head';

export interface MergeBaseResult {
  sha: string;
  source: MergeBaseSource;
  /** The ref the merge-base was computed against (baseRef, the upstream or the default branch). */
  against?: string | undefined;
}

/**
 * Merge-base resolution (overview §7):
 * 1. working directly on the base branch (branch == baseRef) → merge-base with its upstream, so the changes
 *    are the unpushed commits plus the working tree (#107); without an upstream → `HEAD` (uncommitted only);
 * 2. `git merge-base <baseRef> HEAD`;
 * 3. baseRef missing/deleted → merge-base with the repo default branch (`origin/HEAD` → `main` → `master`);
 * 4. → `startCommit`; 5. → `HEAD`.
 */
export async function resolveMergeBase(
  base: { baseRef?: string | undefined; startCommit?: string | undefined },
  ops: MergeBaseOps,
): Promise<MergeBaseResult | undefined> {
  const branch = ops.currentBranch();
  const { baseRef, startCommit } = base;
  if (baseRef && branch === baseRef) {
    const upstream = ops.upstream();
    if (upstream && (await ops.refExists(upstream))) {
      const sha = await ops.mergeBase(upstream, 'HEAD');
      if (sha) return { sha, source: 'upstream', against: upstream };
    }
    const head = ops.head();
    return head ? { sha: head, source: 'head' } : undefined;
  }
  if (baseRef && (await ops.refExists(baseRef))) {
    const sha = await ops.mergeBase(baseRef, 'HEAD');
    if (sha) return { sha, source: 'merge-base', against: baseRef };
  }
  const fallback = await ops.defaultBranch();
  if (fallback && fallback !== branch) {
    const sha = await ops.mergeBase(fallback, 'HEAD');
    if (sha) return { sha, source: 'default-branch', against: fallback };
  }
  if (startCommit && (await ops.refExists(startCommit))) {
    return { sha: startCommit, source: 'start-commit' };
  }
  const head = ops.head();
  return head ? { sha: head, source: 'head' } : undefined;
}

/**
 * The base to show next to the branch (#44): the ref the merge-base was computed against (the recorded base,
 * or the default branch once that is gone or no longer applies); the recorded base while working directly on
 * it; else none.
 */
export function shownBase(
  baseRef: string | undefined,
  branch: string | undefined,
  result: MergeBaseResult | undefined,
): string | undefined {
  if (result?.against) return shortRef(result.against);
  return baseRef && branch === baseRef ? shortRef(baseRef) : undefined;
}

/** A ref as people read it (#154 review): `refs/remotes/upstream/main` → `upstream/main`. */
export function shortRef(ref: string): string {
  return ref.replace(/^refs\/(?:remotes|heads)\//, '');
}

/** Git status letter for decorations: A/M/D/R/C/U. */
export type StatusLetter = 'A' | 'M' | 'D' | 'R' | 'C' | 'U';

/**
 * The letter Source Control shows for a file from its staged and unstaged letters
 * (#41): untracked is U; a deletion on either side wins; a staged add, rename or copy keeps its letter after
 * later edits; otherwise the unstaged letter, else the staged one. Undefined when the file is clean.
 */
export function scmStatus(
  staged: StatusLetter | undefined,
  unstaged: StatusLetter | undefined,
): StatusLetter | undefined {
  if (unstaged === 'U') return 'U';
  if (staged === 'D' || unstaged === 'D') return 'D';
  if (staged === 'A' || staged === 'R' || staged === 'C') return staged;
  return unstaged ?? staged;
}

/**
 * Absolute paths from `git ls-files -z --others --exclude-standard` run in `root` (#109): NUL-separated paths
 * relative to `root`, never quoted. An embedded repository is listed once as `dir/`; the slash is dropped.
 */
export function parseUntracked(output: string, root: string): string[] {
  return output
    .split('\0')
    .filter((p) => p !== '')
    .map((p) => path.join(root, p.replace(/\/$/, '')));
}

/**
 * The upstream from `git rev-parse @{upstream} --abbrev-ref @{upstream}` (#170): its commit sha, then its short
 * name (`origin/main`, or the branch name of a local upstream). Undefined when either line is missing.
 */
export function parseUpstream(output: string): { name: string; sha: string } | undefined {
  const [sha, name] = output
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  return sha && name && /^[0-9a-f]{40,64}$/.test(sha) ? { name, sha } : undefined;
}

/**
 * The common git directory of a repository's git dir (#170): a linked worktree's git dir names it in its
 * `commondir` file (relative to the git dir); otherwise the git dir itself. Remote and branch refs live there.
 */
export function commonDirOf(gitDir: string, commondirFile: string | undefined): string {
  const rel = commondirFile?.trim();
  return rel ? path.resolve(gitDir, rel) : gitDir;
}
