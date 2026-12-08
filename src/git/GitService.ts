import { type SessionStore } from '../model/SessionStore';

/** Branch shown in the Session Info Panel. `branch` undefined + `detachedSha` = detached HEAD. */
export interface BranchInfo {
  branch?: string | undefined;
  detachedSha?: string | undefined;
  baseRef?: string | undefined;
}

export interface ChangedFile {
  path: string;
  status: string;
}

/**
 * Git access for the panels (overview §7). Phase 5 implements it with the built-in Git extension API;
 * until then `RecordGitService` answers from the session record.
 */
export interface GitService {
  /** Branch info for a session or subagent; undefined when its cwd is not a git repository (or unknown). */
  branchInfo(nodeId: string): Promise<BranchInfo | undefined>;
  /** All changes on the branch vs the merge-base; undefined when unavailable. */
  branchChanges(nodeId: string): Promise<ChangedFile[] | undefined>;
}

/** Phase-4 stub: branch/base from the session record; no git process, no Git extension. */
export class RecordGitService implements GitService {
  constructor(private readonly store: SessionStore) {}

  branchInfo(nodeId: string): Promise<BranchInfo | undefined> {
    const s = this.store.getSession(nodeId);
    if (!s) return Promise.resolve(undefined);
    const { baseRef, startCommit } = s.record;
    if (s.branch) return Promise.resolve({ branch: s.branch, baseRef });
    if (startCommit) return Promise.resolve({ detachedSha: startCommit.slice(0, 7), baseRef });
    return Promise.resolve(undefined);
  }

  branchChanges(): Promise<ChangedFile[] | undefined> {
    return Promise.resolve(undefined);
  }
}
