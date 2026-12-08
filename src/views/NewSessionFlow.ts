import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type RepoInfo, type WorktreeService } from '../git/WorktreeService';
import { branchNameProblem, defaultBranchName, worktreePath } from '../git/worktrees';
import { type HarnessRegistry } from '../harness/HarnessRegistry';
import { type KeyValueStore } from '../model/persistence';
import { type SessionStore } from '../model/SessionStore';
import {
  BROWSE_VALUE,
  DEFAULTS_PRESET,
  folderItems,
  harnessItems,
  ISOLATION_WORKTREE,
  isolationItems,
  presetItems,
  recentCwds,
  sourceItems,
} from './newSessionPresentation';
import { BACK, type Back, type Prompter } from './Prompter';

export const RECENT_HARNESSES_KEY = 'soliscodeAiCoder.recentHarnesses';

/** What the New Session flow collected. */
export interface NewSessionPlan {
  harnessId: string;
  harnessName: string;
  folder: string;
  /** Present when the user chose "New worktree". */
  worktree?: { repoRoot: string; branch: string; source: string; path: string } | undefined;
  /** Empty = just create the session. */
  prompt: string;
  /** Start preset (#28); undefined = the harness defaults only. */
  presetId?: string | undefined;
}

type Step =
  'harness' | 'preset' | 'folder' | 'isolation' | 'branch' | 'source' | 'location' | 'prompt';

export interface NewSessionFlowDeps {
  registry: HarnessRegistry;
  store: SessionStore;
  worktrees: WorktreeService;
  prompter: Prompter;
  /** Recently used harnesses (globalState). */
  memory: KeyValueStore;
  now?: (() => Date) | undefined;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

const TITLE = 'New Session';

/**
 * The multi-step New Session QuickPick (phase 7 §1) with a Back button: harness → [start options, #28] →
 * folder → isolation (git folders only) → [branch → source → location] → initial prompt. Only collects answers;
 * `SessionsPanel` runs the plan.
 */
export class NewSessionFlow {
  private harnessId: string | undefined;
  private harnessName = '';
  private folder: string | undefined;
  private repo: RepoInfo | undefined;
  private isolation: string | undefined;
  private branch: string | undefined;
  private branchError: string | undefined;
  private source: string | undefined;
  private location: string | undefined;
  private locationError: string | undefined;
  private prompt = '';
  private presetId: string | undefined;

  constructor(private readonly deps: NewSessionFlowDeps) {}

  private steps(): Step[] {
    const presets = this.harnessId
      ? (this.deps.registry.get(this.harnessId)?.startPresets ?? [])
      : [];
    return [
      'harness',
      // Only for harnesses with presets (#28).
      ...(presets.length ? (['preset'] as const) : []),
      'folder',
      ...(this.repo ? (['isolation'] as const) : []),
      ...(this.repo && this.isolation === ISOLATION_WORKTREE
        ? (['branch', 'source', 'location'] as const)
        : []),
      'prompt',
    ];
  }

  async collect(): Promise<NewSessionPlan | undefined> {
    let i = 0;
    for (;;) {
      const steps = this.steps();
      const step = steps[i];
      if (!step) break;
      const result = await this.ask(step, i + 1, steps.length);
      if (result === undefined) return undefined;
      if (result === BACK) i = Math.max(0, i - 1);
      else if (result === 'next') i++;
      // 'again': repeat the step (e.g. Browse… cancelled, branch already exists)
    }
    if (!this.harnessId || !this.folder) return undefined;
    const worktree =
      this.repo &&
      this.isolation === ISOLATION_WORKTREE &&
      this.branch &&
      this.source &&
      this.location
        ? {
            repoRoot: this.repo.root,
            branch: this.branch,
            source: this.source,
            path: this.location,
          }
        : undefined;
    return {
      harnessId: this.harnessId,
      harnessName: this.harnessName,
      folder: this.folder,
      worktree,
      prompt: this.prompt.trim(),
      presetId: this.presetId,
    };
  }

  private recentHarnesses(): string[] {
    const stored = this.deps.memory.get(RECENT_HARNESSES_KEY);
    return Array.isArray(stored) ? stored.filter((s): s is string => typeof s === 'string') : [];
  }

  private async ask(
    step: Step,
    n: number,
    total: number,
  ): Promise<'next' | 'again' | Back | undefined> {
    const { prompter } = this.deps;
    const base = { step: n, totalSteps: total };
    switch (step) {
      case 'harness': {
        const items = harnessItems(this.deps.registry.getAll(), this.recentHarnesses());
        const active = this.harnessId;
        const picked = await prompter.stepPick(
          active ? items.map((i) => ({ ...i, picked: i.value === active })) : items,
          {
            ...base,
            title: `${TITLE} — Harness`,
            placeholder: 'Which agent should run the session?',
          },
        );
        if (picked === undefined || picked === BACK) return picked;
        if (typeof picked.value !== 'string') return 'again';
        // Presets belong to a harness.
        if (picked.value !== this.harnessId) this.presetId = undefined;
        this.harnessId = picked.value;
        this.harnessName = picked.label;
        return 'next';
      }
      case 'preset': {
        const harness = this.harnessId ? this.deps.registry.get(this.harnessId) : undefined;
        if (!harness) return 'next';
        const picked = await prompter.stepPick(presetItems(harness, this.presetId), {
          ...base,
          title: `${TITLE} — Start Options`,
          placeholder: `How should the ${this.harnessName} session start?`,
        });
        if (picked === undefined || picked === BACK) return picked;
        this.presetId =
          typeof picked.value === 'string' && picked.value !== DEFAULTS_PRESET
            ? picked.value
            : undefined;
        return 'next';
      }
      case 'folder': {
        const workspaceFolders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({
          name: f.name,
          path: f.uri.fsPath,
        }));
        const recent: string[] = [];
        for (const cwd of recentCwds(
          this.deps.store.topLevel().map((s) => s.record),
          10,
        )) {
          if (recent.length < 5 && (await isDirectory(cwd))) recent.push(cwd);
        }
        let items = folderItems(workspaceFolders, recent);
        if (this.folder) items = items.map((i) => ({ ...i, picked: i.value === this.folder }));
        const picked = await prompter.stepPick(items, {
          ...base,
          title: `${TITLE} — Working Directory`,
          placeholder: 'Where should the agent work?',
        });
        if (picked === undefined || picked === BACK) return picked;
        let folder = typeof picked.value === 'string' ? picked.value : undefined;
        if (folder === BROWSE_VALUE)
          folder = await prompter.browseFolder(`${TITLE} — Working Directory`);
        if (!folder) return 'again';
        if (folder !== this.folder) {
          this.folder = folder;
          this.repo = await this.deps.worktrees.repoInfo(folder);
          this.isolation = undefined;
          this.branch = undefined;
          this.source = undefined;
          this.location = undefined;
        }
        return 'next';
      }
      case 'isolation': {
        const repo = this.repo;
        if (!repo) return 'next';
        const items = isolationItems(repo.branch, repo.head).map((i) =>
          this.isolation ? { ...i, picked: i.value === this.isolation } : i,
        );
        const picked = await prompter.stepPick(items, {
          ...base,
          title: `${TITLE} — Isolation`,
          placeholder: `${repo.root} is a git repository`,
        });
        if (picked === undefined || picked === BACK) return picked;
        if (typeof picked.value !== 'string') return 'again';
        this.isolation = picked.value;
        return 'next';
      }
      case 'branch': {
        const value =
          this.branch ??
          defaultBranchName(this.harnessId ?? 'agent', (this.deps.now ?? (() => new Date()))());
        const answer = await prompter.stepInput({
          ...base,
          title: `${TITLE} — New Branch`,
          value,
          prompt: 'Name of the branch created for the worktree.',
          error: this.branchError,
          validate: branchNameProblem,
        });
        this.branchError = undefined;
        if (answer === undefined || answer === BACK) return answer;
        const name = answer.trim();
        const problem = branchNameProblem(name);
        this.branch = name;
        if (problem) {
          this.branchError = problem;
          return 'again';
        }
        if (this.repo && (await this.deps.worktrees.branchExists(this.repo.root, name))) {
          this.branchError = `A branch named "${name}" already exists.`;
          return 'again';
        }
        this.location = undefined; // derived from the branch name
        return 'next';
      }
      case 'source': {
        const repo = this.repo;
        if (!repo) return 'next';
        const picked = await prompter.stepPick(
          sourceItems(repo.branches, repo.branch, repo.head, this.source),
          {
            ...base,
            title: `${TITLE} — Source Branch`,
            placeholder: `Branch ${this.branch ?? ''} starts from…`,
          },
        );
        if (picked === undefined || picked === BACK) return picked;
        if (typeof picked.value !== 'string') return 'again';
        this.source = picked.value;
        return 'next';
      }
      case 'location': {
        const repo = this.repo;
        if (!repo || !this.branch) return 'next';
        const template = vscode.workspace
          .getConfiguration('soliscodeAiCoder')
          .get<string>('worktrees.location', '');
        const value = this.location ?? worktreePath(template, repo.root, this.branch, os.homedir());
        const answer = await prompter.stepInput({
          ...base,
          title: `${TITLE} — Worktree Location`,
          value,
          prompt: 'Folder for the new worktree (setting: soliscodeAiCoder.worktrees.location).',
          error: this.locationError,
          validate: (v) => (v.trim() ? undefined : 'Enter a folder.'),
        });
        this.locationError = undefined;
        if (answer === undefined || answer === BACK) return answer;
        this.location = path.resolve(repo.root, answer.trim());
        try {
          await fs.stat(this.location);
          this.locationError = `${this.location} already exists.`;
          return 'again';
        } catch {
          return 'next';
        }
      }
      case 'prompt': {
        const answer = await prompter.stepInput({
          ...base,
          title: `${TITLE} — Initial Prompt`,
          value: this.prompt,
          prompt: 'Optional. Leave empty to just create the session.',
          placeholder: 'What should the agent do?',
        });
        if (answer === undefined || answer === BACK) return answer;
        this.prompt = answer;
        return 'next';
      }
    }
  }
}
