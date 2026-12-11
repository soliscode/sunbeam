/**
 * The delegation port (#29) on `DelegateSessions`, the harness registry and the worktree code of the New Session
 * form (`worktree: true`).
 */
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type WorktreeService } from '../../git/WorktreeService';
import { defaultBranchName, worktreePath } from '../../git/worktrees';
import { type HarnessRegistry } from '../../harness/HarnessRegistry';
import {
  delegatesOf,
  type DelegateSessions,
  type DelegateTurnResult,
} from '../../model/DelegateSessions';
import { type SessionOrigin } from '../../model/replaceSession';
import { type SessionStore } from '../../model/SessionStore';
import { delegateOf, type SessionLive } from '../../model/types';
import { leavesBase } from '../../util/roots';
import { sessionTitle } from '../../views/sessionPresentation';
import {
  type AgentChoice,
  type DelegateRequest,
  type DelegateSummary,
  type DelegationPort,
} from './delegationControl';

interface Deps {
  store: SessionStore;
  registry: HarnessRegistry;
  delegates: DelegateSessions;
  worktrees: WorktreeService;
  now?: (() => Date) | undefined;
}

export class VscodeDelegation implements DelegationPort {
  constructor(private readonly d: Deps) {}

  agents(): AgentChoice[] {
    return this.d.registry.getAll().map((h) => ({
      id: h.id,
      name: h.displayName,
      presets: (h.startPresets ?? []).map((p) => ({ id: p.id, label: p.label })),
      keepsDelegateAlive: this.keepsAlive(h.id),
    }));
  }

  /** Learned from the harness's sessions in this window: an agent that can neither resume nor load. */
  private keepsAlive(harnessId: string): boolean | undefined {
    const known = this.d.store
      .topLevel()
      .find((s) => s.record.harnessId === harnessId && s.capabilities !== undefined);
    return known ? !known.capabilities?.resume : undefined;
  }

  isDelegate(id: string): boolean {
    const node = this.d.store.getSession(id);
    return node !== undefined && delegateOf(node.record) !== undefined;
  }

  delegates(callerId: string): DelegateSummary[] {
    return delegatesOf(this.d.store, callerId)
      .sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt))
      .map((s) => this.summary(s));
  }

  private summary(s: SessionLive): DelegateSummary {
    const r = s.record;
    return {
      id: s.id,
      title: sessionTitle(s),
      harnessId: r.harnessId,
      harness: this.d.registry.get(r.harnessId)?.displayName ?? r.harnessId,
      cwd: r.cwd,
      turnState: delegateOf(r)?.turn?.state,
      connected: s.connected,
      ...(r.createdWorktree && r.createdBranch
        ? { worktree: { path: r.createdWorktree, branch: r.createdBranch } }
        : {}),
    };
  }

  runningFor(callerId: string): number {
    return this.d.delegates.runningFor(callerId);
  }

  maxRunning(): number {
    return Math.max(
      0,
      vscode.workspace.getConfiguration('sunbeam').get<number>('delegation.maxRunning', 0),
    );
  }

  async start(
    callerId: string,
    request: DelegateRequest,
  ): Promise<{ delegateId: string; done: Promise<DelegateTurnResult> }> {
    const caller = this.d.store.getSession(callerId);
    if (!caller) throw new Error(`Unknown session ${callerId}`);
    if (delegateOf(caller.record)) throw new Error('A delegate cannot delegate further.');
    const { cwd: callerCwd, additionalDirectories } = caller.record;
    const place = request.worktree
      ? await this.createWorktree(callerCwd, request.harnessId)
      : { cwd: callerCwd, origin: undefined };
    try {
      return await this.d.delegates.start({
        callerId,
        harnessId: request.harnessId,
        presetId: request.presetId,
        cwd: place.cwd,
        additionalDirectories: [...additionalDirectories],
        origin: place.origin,
        title: request.title ?? request.prompt,
        prompt: request.prompt,
      });
    } catch (err) {
      // Never removed without the user: Clean Up Session Worktrees offers it.
      if (place.origin?.createdWorktree)
        throw new Error(
          `${err instanceof Error ? err.message : String(err)} The worktree ${place.origin.createdWorktree} ` +
            `(branch ${place.origin.createdBranch ?? ''}) was kept; the user can remove it with ` +
            'Sunbeam: Clean Up Session Worktrees.',
          { cause: err },
        );
      throw err;
    }
  }

  /**
   * A new worktree and branch off the caller's branch (its commit when detached), like the New Session form's: the
   * branch is `agent/<harness>-<time>` (made unique), the folder follows `sunbeam.worktrees.location`. A caller
   * in a subfolder of its repository gets the same subfolder in the worktree.
   */
  private async createWorktree(
    callerCwd: string,
    harnessId: string,
  ): Promise<{ cwd: string; origin: SessionOrigin }> {
    const { worktrees } = this.d;
    const repo = await worktrees.repoInfo(callerCwd);
    if (!repo)
      throw new Error(`${callerCwd} is not in a git repository: no worktree can be created.`);
    const source = repo.branch ?? repo.head;
    if (!source) throw new Error('The repository has no commit to branch from.');
    const base = defaultBranchName(harnessId, (this.d.now ?? (() => new Date()))());
    let branch = base;
    for (let n = 2; await worktrees.branchExists(repo.root, branch); n++) branch = `${base}-${n}`;
    const location = vscode.workspace
      .getConfiguration('sunbeam')
      .get<string>('worktrees.location', '');
    const created = await worktrees.create({
      repoRoot: repo.root,
      branch,
      source,
      path: worktreePath(location, repo.root, branch, os.homedir()),
    });
    const rel = path.relative(repo.root, callerCwd);
    return {
      cwd: rel && !leavesBase(rel) ? path.join(created.path, rel) : created.path,
      origin: {
        baseRef: source,
        startCommit: created.startCommit,
        createdWorktree: created.path,
        createdBranch: created.branch,
        worktreeRepo: created.repoRoot,
      },
    };
  }

  continue(delegateId: string, prompt: string): Promise<DelegateTurnResult> {
    return this.d.delegates.continue(delegateId, prompt);
  }

  running(delegateId: string): Promise<DelegateTurnResult> | undefined {
    return this.d.delegates.running(delegateId);
  }

  lastResult(delegateId: string): DelegateTurnResult | undefined {
    return this.d.delegates.lastResult(delegateId);
  }

  end(delegateId: string): Promise<void> {
    return this.d.delegates.end(delegateId);
  }
}
