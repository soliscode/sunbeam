/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type BaseRefSource } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { FsWorktreeProbe, type WorktreeProbe } from '../model/worktreeProbe';
import { Emitter, type Event } from '../util/emitter';
import { errorMessage, type Logger } from '../util/logger';
import { GitCliError } from './cli/gitCli';
import { type ChangedFile, type GitProvider, type GitRepository } from './GitProvider';
import {
  parseUntracked,
  parseUpstream,
  resolveMergeBase,
  scmStatus,
  shownBase,
  type MergeBaseResult,
  type StatusLetter,
} from './mergeBase';
import { isInside, realpath } from './paths';
import { textAt } from './snapshots';

/** Branch shown in the Session Info Panel. `branch` undefined + `detachedSha` = detached HEAD. */
export interface BranchInfo {
  branch?: string | undefined;
  detachedSha?: string | undefined;
  baseRef?: string | undefined;
}

export interface BranchCommit {
  sha: string;
  /** First line of the message. */
  subject: string;
  authorName?: string | undefined;
  authorDate?: Date | undefined;
}

/** What the panels, links and prompts ask git about sessions (overview §7). */
export interface SessionGit extends WorktreeProbe, BaseRefSource {
  /** Branch info for a session or subagent; undefined when its cwd is not in a git repository. */
  branchInfo(nodeId: string): Promise<BranchInfo | undefined>;
  /** Merge-base of the node's branch and its recorded base (cached per cwd, HEAD and base). */
  mergeBase(nodeId: string): Promise<MergeBaseResult | undefined>;
  /**
   * Commits on the node's branch since the merge-base, newest first (at most `max`); undefined when the cwd is
   * not in a git repository (#82).
   */
  branchCommits(nodeId: string, max?: number): Promise<BranchCommit[] | undefined>;
  /**
   * A changed file vs HEAD (#61): its diff (staged and unstaged), or the content of a file git does not track
   * yet (or of any file in a repository without commits). Undefined when the file is not in a repository or
   * has no changes.
   */
  fileChange(file: string): Promise<{ diff: string } | { content: string } | undefined>;
  /** All changes vs the merge-base, incl. untracked; undefined when git is unavailable. */
  branchChanges(nodeId: string): Promise<ChangedFile[] | undefined>;
  /**
   * The node's repository as Source Control shows it: staged, unstaged, conflicted and untracked files, one
   * letter per file (#41). Undefined when the cwd is not in a git repository.
   */
  workingChanges(nodeId: string): Promise<ChangedFile[] | undefined>;
  /** Repository root containing a file or directory, if any. */
  repositoryRoot(fileOrDir: string): Promise<string | undefined>;
  /** Whether `file` exists at `ref` in its repository. */
  existsAt(file: string, ref: string): Promise<boolean>;
  /** The text of `file` in a shell-change snapshot tree of `repo` (#112); empty when absent. */
  snapshotText(repo: string, tree: string, file: string): Promise<string>;
  /**
   * A repository's branch or remote refs changed (push, fetch, commit; #170), with its root. Fired
   * before the sessions in that repository are refreshed.
   */
  readonly onDidChangeRefs: Event<string>;
}

const DEFAULT_BRANCH_CANDIDATES = ['origin/HEAD', 'main', 'master'];

/**
 * The remote branch `origin/HEAD` points to (e.g. `origin/main`), found by its commit, so the Branch row shows
 * a branch name (#44); `origin/HEAD` itself when none matches.
 */
async function remoteHeadName(repo: GitRepository, commit: string): Promise<string> {
  try {
    const refs = await repo.remoteBranches('origin');
    const match = refs.find((r) => r.commit === commit && !r.name.endsWith('/HEAD'));
    return match?.name ?? 'origin/HEAD';
  } catch {
    return 'origin/HEAD';
  }
}

/** Whether a session (or subagent) of `store` works in the repository at `repoRoot`. */
export async function sessionWorksIn(store: SessionStore, repoRoot: string): Promise<boolean> {
  const root = await realpath(repoRoot);
  for (const session of store.topLevel()) {
    for (const id of store.subtree(session.id)) {
      const cwd = store.effectiveRoots(id)?.cwd;
      if (cwd && isInside(root, await realpath(cwd))) return true;
    }
  }
  return false;
}

/**
 * Git as sessions see it: each one's branch, base, merge-base and changes, on whatever git the host provides.
 * Without git every query answers "no repository".
 */
export class SessionGitService implements SessionGit {
  private readonly mergeBaseCache = new Map<string, Promise<MergeBaseResult | undefined>>();
  /** In-memory base of worktree subagents (overview §7): parent's branch + worktree HEAD at first sight. */
  private readonly subagentBase = new Map<string, { baseRef?: string; startCommit?: string }>();
  private readonly disposables: { dispose(): void }[] = [];
  private readonly refsEmitter = new Emitter<string>();
  readonly onDidChangeRefs = this.refsEmitter.event;

  /** `provider` stays the caller's to dispose. */
  constructor(
    private readonly store: SessionStore,
    private readonly provider: GitProvider,
    private readonly logger: Logger,
  ) {
    this.disposables.push(
      store.onDidChangeSession((c) => {
        if (
          c.keys.includes('worktree') ||
          c.keys.includes('subagents') ||
          c.keys.includes('record')
        ) {
          this.background(this.syncNode(c.sessionId), 'sync');
        }
      }),
      provider.onDidChangeState((repo) => {
        this.background(this.refreshRepo(repo), 'refresh');
      }),
      provider.onDidChangeRefs((repo) => {
        this.background(this.refreshRepo(repo, true), 'refresh');
      }),
    );
  }

  /** Fire-and-forget work: failures (e.g. a repository deleted meanwhile) are logged, never unhandled. */
  private background(work: Promise<void>, what: string): void {
    work.catch((err: unknown) => {
      this.logger.debug(`git ${what} failed: ${errorMessage(err)}`);
    });
  }

  /**
   * A changed repository: drop its cached merge-bases, report changed refs (so a listener never gets a stale
   * merge-base) and refresh the sessions in it.
   */
  private async refreshRepo(repo: GitRepository, refsChanged = false): Promise<void> {
    const root = await realpath(repo.root);
    for (const key of [...this.mergeBaseCache.keys()])
      if (key.startsWith(`${root}|`)) this.mergeBaseCache.delete(key);
    if (refsChanged) this.refsEmitter.fire(repo.root);
    for (const session of this.store.topLevel()) {
      for (const id of this.store.subtree(session.id)) {
        const cwd = this.store.effectiveRoots(id)?.cwd;
        if (!cwd || !isInside(root, await realpath(cwd))) continue;
        const own = await this.provider.repository(cwd);
        if (!own || (await realpath(own.root)) !== root) continue;
        this.store.setBranch(id, repo.head.branch);
        this.store.gitChanged(id);
      }
    }
  }

  /** Repository root containing a file or directory. */
  async repositoryRoot(fileOrDir: string): Promise<string | undefined> {
    let dir = path.dirname(fileOrDir);
    try {
      if ((await fs.stat(fileOrDir)).isDirectory()) dir = fileOrDir;
    } catch {
      // A deleted file: use its parent directory.
    }
    const repo = await this.provider.repository(dir);
    return repo?.root;
  }

  async isWorktreeRoot(dir: string): Promise<boolean> {
    // Without git, fall back to looking for a `.git` entry.
    if (!(await this.provider.available())) return new FsWorktreeProbe().isWorktreeRoot(dir);
    const repo = await this.provider.repository(dir);
    if (!repo) return false;
    return (await realpath(repo.root)) === (await realpath(dir));
  }

  /** `BaseRefSource`: current branch and HEAD of `cwd` at session creation. */
  async capture(cwd: string): Promise<{ baseRef?: string; startCommit?: string }> {
    const repo = await this.provider.repository(cwd);
    const head = repo?.head;
    return {
      ...(head?.branch ? { baseRef: head.branch } : {}),
      ...(head?.commit ? { startCommit: head.commit } : {}),
    };
  }

  /** Updates branches in a subtree and records the base of worktree subagents seen for the first time. */
  private async syncNode(id: string): Promise<void> {
    for (const nodeId of this.store.subtree(id)) {
      const cwd = this.store.effectiveRoots(nodeId)?.cwd;
      const repo = cwd ? await this.provider.repository(cwd) : undefined;
      if (!repo) continue;
      this.store.setBranch(nodeId, repo.head.branch);
      if ((await this.base(nodeId, repo))?.recorded) this.store.gitChanged(nodeId);
    }
  }

  /**
   * Base of a node: the session record's, or for a worktree subagent the parent's branch and the worktree
   * HEAD the first time it is asked for (in memory, overview §7). Resolved on demand so callers never race
   * the store's debounced worktree event. `recorded` is true when this call recorded a subagent base.
   */
  private async base(
    nodeId: string,
    repo: GitRepository,
  ): Promise<
    | ({ baseRef?: string | undefined; startCommit?: string | undefined } & { recorded?: boolean })
    | undefined
  > {
    const node = this.store.get(nodeId);
    if (!node) return undefined;
    if (node.kind === 'session')
      return { baseRef: node.record.baseRef, startCommit: node.record.startCommit };
    const known = this.subagentBase.get(nodeId);
    if (known || !node.isWorktree) return known ?? {};
    const head = repo.head.commit;
    if (!head) return {}; // repository state not loaded yet: record later
    // Ask git for the parent's branch rather than the store, which may not have it yet.
    const parentCwd = this.store.effectiveRoots(node.parentId)?.cwd;
    const parentRepo = parentCwd ? await this.provider.repository(parentCwd) : undefined;
    const parentBranch = parentRepo?.head.branch ?? this.store.get(node.parentId)?.branch;
    const again = this.subagentBase.get(nodeId);
    if (again) return again; // recorded meanwhile
    const recorded = { ...(parentBranch ? { baseRef: parentBranch } : {}), startCommit: head };
    this.subagentBase.set(nodeId, recorded);
    return { ...recorded, recorded: true };
  }

  async branchInfo(nodeId: string): Promise<BranchInfo | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.provider.repository(cwd) : undefined;
    if (!repo) return undefined;
    const head = repo.head;
    // The base actually in use: a recorded base that was deleted is replaced by the default branch (#44).
    const baseRef = shownBase(
      (await this.base(nodeId, repo))?.baseRef,
      head.branch,
      await this.mergeBase(nodeId),
    );
    if (head.branch) return { branch: head.branch, baseRef };
    return { detachedSha: head.commit?.slice(0, 7), baseRef };
  }

  async mergeBase(nodeId: string): Promise<MergeBaseResult | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.provider.repository(cwd) : undefined;
    if (!repo) return undefined;
    const { baseRef, startCommit } = (await this.base(nodeId, repo)) ?? {};
    const base = { baseRef, startCommit };
    const root = await realpath(repo.root);
    // The upstream matters only while working directly on the base branch (`resolveMergeBase` step 1): read it
    // (a git process) only then. Its part of the key changes on push and fetch, while HEAD may not.
    const onBase = !!base.baseRef && repo.head.branch === base.baseRef;
    const up = onBase ? await this.upstream(repo) : undefined;
    const upstream = up?.name;
    const upstreamKey = onBase ? `${upstream ?? ''}@${up?.version ?? ''}` : '';
    const key = `${root}|${repo.head.commit ?? ''}|${upstreamKey}|${base.baseRef ?? ''}|${base.startCommit ?? ''}`;
    // Never cache without a known HEAD: the repository state may still be loading.
    let cached = repo.head.commit ? this.mergeBaseCache.get(key) : undefined;
    if (!cached) {
      cached = resolveMergeBase(base, {
        currentBranch: () => repo.head.branch,
        head: () => repo.head.commit,
        upstream: () => upstream,
        refExists: async (ref) => {
          try {
            await repo.commitOf(ref);
            return true;
          } catch {
            return false;
          }
        },
        mergeBase: async (a, b) => {
          try {
            return await repo.mergeBase(a, b);
          } catch {
            return undefined;
          }
        },
        defaultBranch: async () => {
          for (const ref of DEFAULT_BRANCH_CANDIDATES) {
            try {
              const commit = await repo.commitOf(ref);
              return ref === 'origin/HEAD' ? await remoteHeadName(repo, commit) : ref;
            } catch {
              // try the next candidate
            }
          }
          return undefined;
        },
      });
      if (repo.head.commit) this.mergeBaseCache.set(key, cached);
    }
    return cached;
  }

  /**
   * The current branch's upstream (short name and commit), read from git itself (#170): VS Code's state keeps
   * the pre-push commit while the window has no focus. Undefined without an upstream (or when it is gone, or HEAD is
   * detached). Falls back to the host's state when git cannot run or fails for another reason. `version` changes on
   * push and fetch: the commit sha (or the host's own).
   */
  private async upstream(
    repo: GitRepository,
  ): Promise<{ name: string; version: string } | undefined> {
    const cli = await this.provider.cli();
    if (cli) {
      try {
        const up = parseUpstream(
          await cli.run(repo.root, ['rev-parse', '@{upstream}', '--abbrev-ref', '@{upstream}']),
        );
        return up && { name: up.name, version: up.sha };
      } catch (err) {
        // Exit 128 is git refusing the revision: no upstream configured, the upstream ref is gone, or HEAD is
        // detached. Anything else (timeout, git not starting, a vanished folder) says nothing about the upstream.
        if (err instanceof GitCliError && err.exitCode === 128) return undefined;
        this.logger.debug(`git rev-parse @{upstream} in ${repo.root} failed: ${errorMessage(err)}`);
      }
    }
    return repo.upstream;
  }

  async branchCommits(nodeId: string, max = 100): Promise<BranchCommit[] | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.provider.repository(cwd) : undefined;
    if (!repo) return undefined;
    const base = await this.mergeBase(nodeId);
    const head = repo.head.commit;
    if (!base || !head || base.sha === head) return [];
    try {
      const commits = await repo.log(`${base.sha}..${head}`, max);
      return commits.map((c) => ({
        sha: c.sha,
        subject: c.message.split('\n')[0] ?? '',
        authorName: c.authorName,
        authorDate: c.authorDate,
      }));
    } catch {
      return [];
    }
  }

  async fileChange(file: string): Promise<{ diff: string } | { content: string } | undefined> {
    const repo = await this.provider.repository(path.dirname(file));
    if (!repo) return undefined;
    const readContent = async () => {
      try {
        return { content: await fs.readFile(file, 'utf8') };
      } catch {
        return undefined;
      }
    };
    if (!repo.head.commit) return readContent();
    const targets = new Set([file, await realpath(file)]);
    const untracked = repo.changes.unstaged.some((c) => c.status === 'U' && targets.has(c.path));
    if (untracked) return readContent();
    try {
      const diff = await repo.diff('HEAD', file);
      return diff.trim() ? { diff } : undefined;
    } catch {
      return undefined;
    }
  }

  async branchChanges(nodeId: string): Promise<ChangedFile[] | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.provider.repository(cwd) : undefined;
    const base = await this.mergeBase(nodeId);
    if (!repo || !base) return undefined;
    const files = [...(await repo.changesSince(base.sha))];
    const seen = new Set(files.map((f) => f.path));
    for (const u of await this.untracked(repo)) {
      if (!seen.has(u)) {
        seen.add(u);
        files.push({ path: u, status: 'U' });
      }
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Untracked files, read from git itself (#109): VS Code's state lags behind the disk while the window
   * has no focus, and it drops file changes that arrive during one of its operations. Listed whatever
   * `git.untrackedChanges` says; `.gitignore` is respected. Falls back to that state when git cannot run.
   */
  private async untracked(repo: GitRepository): Promise<string[]> {
    const root = repo.root;
    const cli = await this.provider.cli();
    if (cli) {
      try {
        return parseUntracked(
          await cli.run(root, ['ls-files', '-z', '--others', '--exclude-standard']),
          root,
        );
      } catch (err) {
        this.logger.debug(`git ls-files in ${root} failed: ${errorMessage(err)}`);
      }
    }
    return repo.changes.unstaged.filter((c) => c.status === 'U').map((c) => c.path);
  }

  async workingChanges(nodeId: string): Promise<ChangedFile[] | undefined> {
    const cwd = this.store.effectiveRoots(nodeId)?.cwd;
    const repo = cwd ? await this.provider.repository(cwd) : undefined;
    if (!repo) return undefined;
    const { staged, unstaged } = repo.changes;
    const index = new Map<string, StatusLetter>(staged.map((c) => [c.path, c.status]));
    const tree = new Map<string, StatusLetter>(unstaged.map((c) => [c.path, c.status]));
    const files: ChangedFile[] = [];
    for (const p of new Set([...index.keys(), ...tree.keys()])) {
      const status = scmStatus(index.get(p), tree.get(p));
      if (status) files.push({ path: p, status });
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  async existsAt(file: string, ref: string): Promise<boolean> {
    const repo = await this.provider.repository(path.dirname(file));
    if (!repo) return false;
    try {
      await repo.show(ref, file);
      return true;
    } catch {
      return false;
    }
  }

  async snapshotText(repo: string, tree: string, file: string): Promise<string> {
    const cli = await this.provider.cli();
    return cli ? textAt(cli, repo, tree, file) : '';
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.refsEmitter.dispose();
  }
}
