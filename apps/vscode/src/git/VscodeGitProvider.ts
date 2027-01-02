/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { GitCli } from '@soliscode/sunbeam-core/git/cli/gitCli';
import {
  type ChangedFile,
  type GitCommit,
  type GitProvider,
  type GitRepository,
} from '@soliscode/sunbeam-core/git/GitProvider';
import { logCommits } from '@soliscode/sunbeam-core/git/log';
import { commonDirOf } from '@soliscode/sunbeam-core/git/mergeBase';
import { isInside, realpath } from '@soliscode/sunbeam-core/git/paths';
import { Emitter } from '@soliscode/sunbeam-core/util/emitter';
import { errorMessage, type Logger } from '@soliscode/sunbeam-core/util/logger';
import { ChangePoller } from '@soliscode/sunbeam-core/util/changePoller';
import { statusLetter } from './status';
import { type API, type Change, type GitExtension, type Repository } from './vendor/git';

/** The git directory of a repository or linked worktree (`.git` directory, or the `gitdir:` of a `.git` file). */
async function resolveGitDir(root: string): Promise<string | undefined> {
  const dotGit = path.join(root, '.git');
  try {
    if ((await fs.stat(dotGit)).isDirectory()) return dotGit;
    const match = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, 'utf8'));
    return match?.[1] ? path.resolve(root, match[1].trim()) : undefined;
  } catch {
    return undefined;
  }
}

/** The common git directory of `gitDir` (where a linked worktree's refs live); `gitDir` itself otherwise. */
async function resolveCommonDir(gitDir: string): Promise<string> {
  let commondir: string | undefined;
  try {
    commondir = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8');
  } catch {
    // not a linked worktree
  }
  return commonDirOf(gitDir, commondir);
}

/** Worktree operations of the Git extension API on newer VS Code (not in the 1.106 typings we vendor). */
interface WorktreeApi {
  createWorktree?(options: { path?: string; commitish?: string; branch?: string }): Promise<string>;
  deleteWorktree?(path: string, options?: { force?: boolean }): Promise<void>;
}

function changedFile(c: Change): ChangedFile {
  return {
    path: c.uri.fsPath,
    status: statusLetter(c.status),
    ...(c.renameUri ? { originalPath: c.originalUri.fsPath } : {}),
  };
}

/** `GitRepository` on a repository of the Git extension; stateless, so a new one per answer is fine. */
class VscodeGitRepository implements GitRepository {
  readonly fetch?: NonNullable<GitRepository['fetch']>;
  readonly createWorktree?: NonNullable<GitRepository['createWorktree']>;
  readonly deleteWorktree?: NonNullable<GitRepository['deleteWorktree']>;

  constructor(
    private readonly repo: Repository & WorktreeApi,
    private readonly cli: () => Promise<GitCli | undefined>,
  ) {
    if (typeof repo.fetch === 'function')
      this.fetch = async (remote, refspec) => {
        try {
          await repo.fetch({ remote, ref: refspec });
        } catch (err) {
          // The Git extension's GitError has a generic message; git's own words are in `stderr`.
          const stderr = (err as { stderr?: unknown } | undefined)?.stderr;
          const detail =
            typeof stderr === 'string' && stderr.trim() ? stderr.trim() : errorMessage(err);
          throw new Error(detail, { cause: err });
        }
      };
    if (typeof repo.createWorktree === 'function')
      this.createWorktree = async ({ path: target, branch, source }) => {
        await repo.createWorktree?.({ path: target, commitish: source, branch });
      };
    if (typeof repo.deleteWorktree === 'function')
      this.deleteWorktree = async (target, { force }) => {
        await repo.deleteWorktree?.(target, { force });
      };
  }

  get root(): string {
    return this.repo.rootUri.fsPath;
  }

  get head(): GitRepository['head'] {
    const head = this.repo.state.HEAD;
    return { branch: head?.name, commit: head?.commit };
  }

  get upstream(): GitRepository['upstream'] {
    const head = this.repo.state.HEAD;
    const up = head?.upstream;
    if (!up) return undefined;
    // `.` is a local upstream (`branch --set-upstream-to <local branch>`): the ref is the branch name.
    const name = up.remote === '.' ? up.name : `${up.remote}/${up.name}`;
    return { name, version: `${up.commit ?? ''}:${head.ahead ?? ''}/${head.behind ?? ''}` };
  }

  get changes(): GitRepository['changes'] {
    const { indexChanges, mergeChanges, workingTreeChanges, untrackedChanges } = this.repo.state;
    return {
      staged: indexChanges.map(changedFile),
      // With the default `git.untrackedChanges: "mixed"` untracked files are in `workingTreeChanges`.
      unstaged: [
        ...[...mergeChanges, ...workingTreeChanges].map(changedFile),
        ...untrackedChanges.map((c): ChangedFile => ({ path: c.uri.fsPath, status: 'U' })),
      ],
    };
  }

  async commitOf(ref: string): Promise<string> {
    return (await this.repo.getCommit(ref)).hash;
  }

  async remoteBranches(remote: string): Promise<{ name: string; commit?: string | undefined }[]> {
    const refs = await this.repo.getRefs({ pattern: `refs/remotes/${remote}` });
    return refs.flatMap((r) => (r.name ? [{ name: r.name, commit: r.commit }] : []));
  }

  mergeBase(a: string, b: string): Promise<string | undefined> {
    return this.repo.getMergeBase(a, b);
  }

  async log(range: string, max: number): Promise<GitCommit[]> {
    // Not the Git extension's `log`: it ignores `maxEntries` when a range is given and reads every commit.
    const cli = await this.cli();
    if (!cli) throw new Error('Git is not available.');
    return logCommits(cli, this.root, range, max);
  }

  async changesSince(ref: string): Promise<ChangedFile[]> {
    return (await this.repo.diffWith(ref)).map(changedFile);
  }

  diff(ref: string, file: string): Promise<string> {
    return this.repo.diffWith(ref, file);
  }

  show(ref: string, file: string): Promise<string> {
    return this.repo.show(ref, file);
  }
}

/**
 * `GitProvider` on the built-in Git extension API v1. When the Git extension is disabled or missing, git is
 * unavailable (git sections hide) and a one-time message explains why.
 */
export class VscodeGitProvider implements GitProvider, vscode.Disposable {
  private api: API | undefined;
  private ready: Promise<API | undefined> | undefined;
  private warned = false;
  private disposed = false;
  /** Watchers of each open repository, disposed when the Git extension closes it (#26). */
  private readonly watched = new Map<Repository, { dispose(): void }[]>();
  private readonly disposables: { dispose(): void }[] = [];
  /** Debounce timers per repository, so a change in one repo never swallows another's refresh. */
  private readonly refreshTimers = new Map<Repository, ReturnType<typeof setTimeout>>();
  private readonly stateEmitter = new Emitter<GitRepository>();
  readonly onDidChangeState = this.stateEmitter.event;
  private readonly refsEmitter = new Emitter<GitRepository>();
  readonly onDidChangeRefs = this.refsEmitter.event;
  /** Catches the ref changes the file watcher misses (#372), for repositories in use. */
  private readonly refPoller = new ChangePoller(undefined, (root, err) => {
    this.logger.debug(`git ref poll of ${root} failed: ${errorMessage(err)}`);
  });

  /** `inUse`: whether a session works in the repository at a root; only those are polled for ref changes. */
  constructor(
    private readonly inUse: (root: string) => Promise<boolean>,
    private readonly logger: Logger,
  ) {}

  /** Fire-and-forget work: failures (e.g. a repository deleted meanwhile) are logged, never unhandled. */
  private background(work: Promise<void>, what: string): void {
    work.catch((err: unknown) => {
      this.logger.debug(`git ${what} failed: ${errorMessage(err)}`);
    });
  }

  /** The Git extension API, once enabled and initialized; undefined when git is unavailable. */
  private async gitApi(): Promise<API | undefined> {
    this.ready ??= this.loadApi();
    return this.ready;
  }

  private async loadApi(): Promise<API | undefined> {
    const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!ext) {
      this.unavailable('the built-in Git extension is not installed');
      return;
    }
    try {
      const exports = ext.isActive ? ext.exports : await ext.activate();
      if (!exports.enabled) {
        this.unavailable('the built-in Git extension is disabled (git.enabled)');
        return;
      }
      const api = exports.getAPI(1);
      if (api.state !== 'initialized') {
        await new Promise<void>((resolve) => {
          const done = () => {
            sub.dispose();
            resolve();
          };
          const sub = api.onDidChangeState((s) => {
            if (s === 'initialized') done();
          });
          this.disposables.push({ dispose: done });
          if (this.disposed) done();
        });
      }
      // Disposed while the Git extension started: watch nothing.
      if (this.disposed) return;
      this.api = api;
      for (const repo of api.repositories) this.watch(repo);
      this.disposables.push(
        api.onDidOpenRepository((repo) => {
          this.watch(repo);
        }),
        api.onDidCloseRepository((repo) => {
          this.unwatch(repo);
        }),
      );
      return api;
    } catch (err) {
      this.unavailable(errorMessage(err));
      return;
    }
  }

  private unavailable(reason: string): undefined {
    this.logger.warn(`Git integration unavailable: ${reason}`);
    if (!this.warned) {
      this.warned = true;
      void vscode.window.showInformationMessage(
        `Sunbeam: branch, merge-base and diff links are hidden because ${reason}.`,
      );
    }
    return undefined;
  }

  async available(): Promise<boolean> {
    return (await this.gitApi()) !== undefined;
  }

  /** Repository state changes (commits, branch switches) → `onDidChangeState`, debounced. */
  private watch(repo: Repository): void {
    if (this.disposed || this.watched.has(repo)) return;
    const own: { dispose(): void }[] = [];
    this.watched.set(repo, own);
    this.background(this.watchGitDir(repo, own), 'watch');
    own.push(
      repo.state.onDidChange(() => {
        clearTimeout(this.refreshTimers.get(repo));
        this.refreshTimers.set(
          repo,
          setTimeout(() => {
            this.refreshTimers.delete(repo);
            this.stateEmitter.fire(this.wrap(repo));
          }, 100),
        );
      }),
    );
  }

  /** A closed repository: stop watching it, so nothing asks the Git extension about it any more. */
  private unwatch(repo: Repository): void {
    const own = this.watched.get(repo);
    if (!own) return;
    this.watched.delete(repo);
    clearTimeout(this.refreshTimers.get(repo));
    this.refreshTimers.delete(repo);
    for (const d of own) d.dispose();
  }

  /**
   * The Git extension misses `.git` changes of repositories outside the workspace folders (agent worktrees
   * often live there) and of nested repositories in ignored folders: watch HEAD and index of every opened
   * repository and ask the extension to re-read its status (debounced; a redundant status is harmless).
   * Branch and remote refs (in the common git dir) are watched too (#170): a push or fetch changes neither HEAD
   * nor the index, and the extension refreshes only while the window has focus, so a ref change is also reported
   * directly (`onDidChangeRefs`).
   */
  private async watchGitDir(repo: Repository, own: { dispose(): void }[]): Promise<void> {
    const root = repo.rootUri.fsPath;
    const gitDir = await resolveGitDir(root);
    // Closed meanwhile: `own` was already disposed.
    if (!gitDir || this.watched.get(repo) !== own) return;
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(gitDir), '{HEAD,index}'),
    );
    const commonDir = await resolveCommonDir(gitDir);
    // Recursive only below `refs/`: a recursive watcher on the git dir would also report every object write.
    const refsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(
        vscode.Uri.file(path.join(commonDir, 'refs')),
        '{heads,remotes}/**',
      ),
    );
    const packedRefsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(commonDir), 'packed-refs'),
    );
    // Closed while the common dir was resolved.
    if (this.watched.get(repo) !== own) {
      watcher.dispose();
      refsWatcher.dispose();
      packedRefsWatcher.dispose();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refsChanged = false;
    const poke = (refs: boolean) => {
      refsChanged ||= refs;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (refsChanged) {
          refsChanged = false;
          this.refsEmitter.fire(this.wrap(repo));
        }
        // A deleted repository (a worktree removed outside VS Code, or the delete that fired this event): its
        // status would only spawn git in a missing folder (#26).
        void fs.stat(root).then(
          () =>
            repo.status().catch((err: unknown) => {
              this.logger.debug(`git status of ${root} failed: ${errorMessage(err)}`);
            }),
          () => {
            this.logger.debug(`git status of ${root} skipped: the folder no longer exists`);
          },
        );
      }, 100);
    };
    // Wrapped: the events pass a Uri, which must not reach `poke`'s flag.
    const pokeStatus = () => {
      poke(false);
    };
    // #372: on Linux the watchers below can miss a new refs folder and everything in it afterwards. The baseline is
    // read now, also before a session works in the repository (it may be opened just before its session is added).
    const poll = this.refPoller.add({
      label: root,
      read: () => this.readRefs(root),
      wanted: () => this.inUse(root),
      changed: () => {
        poke(true);
      },
    });
    const pokeRefs = () => {
      poll.touched();
      poke(true);
    };
    own.push(
      poll,
      watcher,
      watcher.onDidChange(pokeStatus),
      watcher.onDidCreate(pokeStatus),
      watcher.onDidDelete(pokeStatus),
      refsWatcher,
      refsWatcher.onDidChange(pokeRefs),
      refsWatcher.onDidCreate(pokeRefs),
      refsWatcher.onDidDelete(pokeRefs),
      packedRefsWatcher,
      packedRefsWatcher.onDidChange(pokeRefs),
      packedRefsWatcher.onDidCreate(pokeRefs),
      packedRefsWatcher.onDidDelete(pokeRefs),
      {
        dispose: () => {
          clearTimeout(timer);
        },
      },
    );
  }

  /** The branch and remote refs of the repository at `root`, for the ref poll (#372); undefined when it is gone. */
  private async readRefs(root: string): Promise<string | undefined> {
    try {
      await fs.stat(root);
    } catch {
      return undefined;
    }
    const cli = await this.cli();
    return cli?.run(root, [
      'for-each-ref',
      '--format=%(objectname) %(refname)',
      'refs/heads',
      'refs/remotes',
    ]);
  }

  /** The repository containing `dir`; opens it in SCM when it is a worktree not opened yet. */
  private async repoFor(dir: string): Promise<Repository | undefined> {
    const api = await this.gitApi();
    if (!api) return undefined;
    // A deleted folder (e.g. a worktree removed outside VS Code) has no repository; without this check the
    // Git extension would answer with an enclosing repository, or a stale one.
    try {
      if (!(await fs.stat(dir)).isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    const uri = vscode.Uri.file(dir);
    const known = api.getRepository(uri);
    if (known) {
      // getRepository answers with the closest enclosing repo; a nested worktree must be opened itself.
      const knownRoot = await realpath(known.rootUri.fsPath);
      if (!(await this.hasDotGit(dir, knownRoot))) return known;
    }
    try {
      const opened = (await api.openRepository(uri)) ?? undefined;
      if (opened) {
        this.watch(opened);
        // A freshly opened repository has no state yet (HEAD, changes): load it before answering.
        if (!opened.state.HEAD) await opened.status();
      }
      return opened ?? known ?? undefined;
    } catch {
      return known ?? undefined;
    }
  }

  async repository(dir: string): Promise<GitRepository | undefined> {
    const repo = await this.repoFor(dir);
    return repo && this.wrap(repo);
  }

  private wrap(repo: Repository): GitRepository {
    return new VscodeGitRepository(repo, () => this.cli());
  }

  /** The git executable the Git extension found, as a CLI wrapper; undefined when git is unavailable. */
  async cli(): Promise<GitCli | undefined> {
    const api = await this.gitApi();
    return api ? new GitCli(api.git.path) : undefined;
  }

  /** True when a `.git` entry between `dir` and `knownRoot` (exclusive) marks a nested repo or worktree. */
  private async hasDotGit(dir: string, knownRoot: string): Promise<boolean> {
    let current = await realpath(dir);
    while (current !== knownRoot && isInside(knownRoot, current)) {
      try {
        await fs.stat(path.join(current, '.git'));
        return true;
      } catch {
        current = path.dirname(current);
      }
    }
    return false;
  }

  /** The Git extension's URI for `file` at `ref`; the file itself when git is unavailable. */
  toGitUri(file: string, ref: string): vscode.Uri {
    const uri = vscode.Uri.file(file);
    return this.api ? this.api.toGitUri(uri, ref) : uri;
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    for (const repo of [...this.watched.keys()]) this.unwatch(repo);
    for (const d of this.disposables) d.dispose();
    this.refPoller.dispose();
    this.stateEmitter.dispose();
    this.refsEmitter.dispose();
  }
}
