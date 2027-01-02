/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type Event } from '../util/emitter';
import { type GitCli } from './cli/gitCli';
import { type StatusLetter } from './mergeBase';

/** A changed file as git reports it. */
export interface ChangedFile {
  /** Absolute path in the working tree. */
  path: string;
  status: StatusLetter;
  /** For renames: the path before the rename. A host may set it to `path` for a file that was not renamed. */
  originalPath?: string | undefined;
}

export interface GitCommit {
  sha: string;
  /** The whole message. */
  message: string;
  authorName?: string | undefined;
  authorDate?: Date | undefined;
}

/**
 * One repository or linked worktree of the host. The properties are the state the host last read, which may lag
 * behind the disk; they stay current while the host watches the repository. The methods ask git and reject when it
 * refuses (an unknown ref, a missing file).
 */
export interface GitRepository {
  /** Root of the working tree, as the host spells it (symlinks not resolved). */
  readonly root: string;
  /** `branch` undefined = detached; `commit` undefined = no commits, or the state is not loaded yet. */
  readonly head: { branch?: string | undefined; commit?: string | undefined };
  /** The current branch's upstream (short name); `version` changes when it or the branch moves. */
  readonly upstream: { name: string; version: string } | undefined;
  /**
   * Uncommitted changes. `unstaged` lists conflicts, then the working tree, then untracked files, which always have
   * the letter U. A file may be in both lists.
   */
  readonly changes: { staged: ChangedFile[]; unstaged: ChangedFile[] };
  /** The commit `ref` points to. */
  commitOf(ref: string): Promise<string>;
  /** Branches of `remote` by short name (`origin/main`), its HEAD included. */
  remoteBranches(remote: string): Promise<{ name: string; commit?: string | undefined }[]>;
  mergeBase(a: string, b: string): Promise<string | undefined>;
  /** The commits of `range` (`a..b`), newest first, at most `max`. */
  log(range: string, max: number): Promise<GitCommit[]>;
  /** Tracked files that differ between `ref` and the working tree. */
  changesSince(ref: string): Promise<ChangedFile[]>;
  /** The patch of one file (absolute) between `ref` and the working tree; empty without changes. */
  diff(ref: string, file: string): Promise<string>;
  /** The text of `file` (absolute) at `ref`. */
  show(ref: string, file: string): Promise<string>;
  /**
   * Operations that only some hosts have; absent = use the git CLI. `fetch` signs in as the host does and rejects
   * with git's own words as its message.
   */
  fetch?(remote: string, refspec: string): Promise<void>;
  createWorktree?(options: { path: string; branch: string; source: string }): Promise<void>;
  deleteWorktree?(path: string, options: { force: boolean }): Promise<void>;
}

/**
 * Git as the host offers it (decision record 0002 §3): VS Code's Git extension, later the git CLI with file watchers
 * in the server. What Sunbeam makes of it (bases, merge-bases, branches of sessions) is `SessionGitService`.
 */
export interface GitProvider {
  /** False when the host has no usable git; then there is no repository and no `cli` either. */
  available(): Promise<boolean>;
  /**
   * The repository `dir` is in: the closest one, also when it is a nested repository or worktree the host had not
   * opened yet. Undefined outside git and for a folder that does not exist.
   */
  repository(dir: string): Promise<GitRepository | undefined>;
  cli(): Promise<GitCli | undefined>;
  /** The state of a repository changed (a commit, a branch switch, an edit); bursts arrive as one event. */
  readonly onDidChangeState: Event<GitRepository>;
  /** Branch or remote refs of a repository changed (push, fetch, commit; #170); bursts arrive as one event. */
  readonly onDidChangeRefs: Event<GitRepository>;
}
