import * as vscode from 'vscode';
import { type GitService } from '../git/GitService';
import { type SessionService } from '../model/SessionService';
import { type SessionStore } from '../model/SessionStore';
import { type Prompter } from '../views/Prompter';
import { type PickItem } from '../views/sessionPresentation';
import { nodeTitle } from './chatPresentation';
import { reviewPrompt, type ReviewTarget } from './reviewCommands';

export type ReviewKind = ReviewTarget['kind'];

const SHA = /^[0-9a-f]{4,40}$/i;
const ENTER_SHA = 'enter-sha';

export interface ReviewActionsDeps {
  store: SessionStore;
  sessions: SessionService;
  git: GitService;
  prompter(): Prompter;
  /** The session the palette commands use: the chat in use, else the selected session. */
  currentSession(): string | undefined;
  openChat(sessionId: string): void;
}

/**
 * Review actions (#82): Review Uncommitted Changes, Review Branch Changes vs Base and Review Commit…, from
 * Session Info, the Command Palette and the chat composer. Sends the agent's own review command when it
 * advertises one, else a review prompt (`reviewCommands.ts`), like the composer's Send (queued while a turn
 * runs), then shows the chat.
 */
export class ReviewActions implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly deps: ReviewActionsDeps) {
    const command = (id: string, kind: ReviewKind) =>
      vscode.commands.registerCommand(id, (arg?: unknown) => this.run(this.sessionOf(arg), kind));
    this.disposables = [
      command('sunbeam.review.uncommitted', 'uncommitted'),
      command('sunbeam.review.branch', 'branch'),
      command('sunbeam.review.commit', 'commit'),
      vscode.commands.registerCommand('sunbeam.review', (arg?: unknown) =>
        this.run(this.sessionOf(arg)),
      ),
    ];
  }

  /** A Session Info row (`{nodeId}`), a session id, or nothing (the current session); subagents → their session. */
  private sessionOf(arg: unknown): string | undefined {
    const id =
      typeof arg === 'string'
        ? arg
        : typeof arg === 'object' &&
            arg !== null &&
            typeof (arg as { nodeId?: unknown }).nodeId === 'string'
          ? (arg as { nodeId: string }).nodeId
          : this.deps.currentSession();
    return id ? this.deps.store.rootOf(id)?.id : undefined;
  }

  /** Runs a review on `sessionId`; asks which one when `kind` is not given (the composer's Review button). */
  async run(sessionId: string | undefined, kind?: ReviewKind): Promise<void> {
    const { store } = this.deps;
    const session = sessionId ? store.getSession(sessionId) : undefined;
    if (!sessionId || !session) {
      void vscode.window.showInformationMessage('Select a session to review its changes.');
      return;
    }
    if (!session.connected) {
      void vscode.window.showInformationMessage(
        `"${nodeTitle(store, sessionId)}" is not connected. Reconnect it to run a review.`,
      );
      return;
    }
    const chosen = kind ?? (await this.pickKind(sessionId));
    if (!chosen) return;
    const target = await this.target(sessionId, chosen);
    if (!target) return;
    await this.deps.sessions.submit(sessionId, reviewPrompt(target, session.commands));
    this.deps.openChat(sessionId);
  }

  private async pickKind(sessionId: string): Promise<ReviewKind | undefined> {
    const base = (await this.deps.git.branchInfo(sessionId).catch(() => undefined))?.baseRef;
    const items: PickItem[] = [
      { label: '$(diff) Review Uncommitted Changes', value: 'uncommitted' },
      {
        label: '$(git-compare) Review Branch Changes vs Base',
        ...(base ? { description: `vs ${base}` } : {}),
        value: 'branch',
      },
      { label: '$(git-commit) Review Commit…', value: 'commit' },
    ];
    const picked = await this.deps.prompter().pick(items, {
      title: `Review: ${nodeTitle(this.deps.store, sessionId)}`,
      placeholder: 'What should the agent review?',
    });
    const value = picked?.value;
    return value === 'uncommitted' || value === 'branch' || value === 'commit' ? value : undefined;
  }

  private async target(sessionId: string, kind: ReviewKind): Promise<ReviewTarget | undefined> {
    if (kind === 'uncommitted') return { kind };
    const { git } = this.deps;
    const mergeBase = await git.mergeBase(sessionId).catch(() => undefined);
    if (!mergeBase) {
      void vscode.window.showInformationMessage(
        "The session's working directory is not in a git repository.",
      );
      return undefined;
    }
    if (kind === 'branch') {
      const branch = (await git.branchInfo(sessionId).catch(() => undefined))?.branch;
      const compared = mergeBase.source === 'merge-base' || mergeBase.source === 'default-branch';
      return {
        kind,
        mergeBase: mergeBase.sha,
        ...(compared && mergeBase.against ? { base: mergeBase.against } : {}),
        ...(branch ? { branch } : {}),
      };
    }
    return this.pickCommit(sessionId);
  }

  private async pickCommit(sessionId: string): Promise<ReviewTarget | undefined> {
    const commits = (await this.deps.git.branchCommits(sessionId).catch(() => undefined)) ?? [];
    const items: PickItem[] = [
      ...commits.map((c) => ({
        label: c.subject || '(no message)',
        description: [c.sha.slice(0, 7), c.authorName].filter(Boolean).join(' · '),
        value: c.sha,
      })),
      ...(commits.length ? [{ label: '', separator: true }] : []),
      { label: '$(edit) Enter a SHA…', value: ENTER_SHA },
    ];
    const picked = await this.deps.prompter().pick(items, {
      title: 'Review Commit',
      placeholder: commits.length
        ? 'Commits on this branch since its base, newest first'
        : 'No commits on this branch since its base',
    });
    if (typeof picked?.value !== 'string') return undefined;
    if (picked.value !== ENTER_SHA) {
      const commit = commits.find((c) => c.sha === picked.value);
      return { kind: 'commit', sha: picked.value, ...(commit ? { subject: commit.subject } : {}) };
    }
    const typed = (
      await this.deps
        .prompter()
        .input({ title: 'Review Commit', prompt: 'Commit SHA (4–40 hex digits)' })
    )?.trim();
    if (!typed) return undefined;
    if (!SHA.test(typed)) {
      void vscode.window.showWarningMessage(`"${typed}" is not a commit SHA.`);
      return undefined;
    }
    return { kind: 'commit', sha: typed };
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
