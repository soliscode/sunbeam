/**
 * The New Session form (#32): an editor-area webview tab with every option on one page. Owns the pure
 * `NewSessionFormModel`, sends it to the webview after every change and runs the plan on Create.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import * as vscode from 'vscode';
import { type WorktreeService } from '../../git/WorktreeService';
import { worktreePath } from '../../git/worktrees';
import { type HarnessRegistry } from '../../harness/HarnessRegistry';
import { type KeyValueStore } from '../../model/persistence';
import { type SessionStore } from '../../model/SessionStore';
import { errorMessage, type Logger } from '../../util/logger';
import { recentCwds } from '../newSessionPresentation';
import { type Prompter } from '../Prompter';
import {
  type FormLookups,
  type FormPrefill,
  NewSessionFormModel,
  type NewSessionPlan,
  RECENT_HARNESSES_KEY,
} from './formModel';
import {
  type FieldName,
  type FormMessage,
  type HostMessage,
  type RenderedField,
} from './webview/protocol';

const VIEW_TYPE = 'soliscodeAiCoder.newSession';

const FIELDS: readonly FieldName[] = [
  'harness',
  'preset',
  'folder',
  'isolation',
  'branch',
  'source',
  'location',
  'title',
  'prompt',
];

export interface NewSessionFormsDeps {
  extensionUri: vscode.Uri;
  registry: HarnessRegistry;
  store: SessionStore;
  worktrees: WorktreeService;
  /** Recently used harnesses (globalState). */
  memory: KeyValueStore;
  prompter: () => Prompter;
  log: Logger;
  testMode?: boolean | undefined;
  now?: (() => Date) | undefined;
}

/** Runs the plan; resolves to true when the session started (the form then closes). */
export type SubmitPlan = (plan: NewSessionPlan) => Promise<boolean>;

/** What the webview last reported (integration tests). */
export interface RenderedForm {
  fields: Record<FieldName, RenderedField>;
  replaces: string;
  busy: boolean;
  formError: string;
}

function formHtml(webview: vscode.Webview, dist: vscode.Uri, nonce: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'newSession.js'));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'newSession.css'));
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" nonce="${nonce}" href="${style.toString()}">
<title>New Session</title>
</head>
<body>
<script nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Checks a message from the webview (untrusted input). */
function parseFormMessage(raw: unknown): FormMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  switch (m['type']) {
    case 'ready':
    case 'browse':
    case 'create':
    case 'cancel':
      return { type: m['type'] };
    case 'change':
      return FIELDS.includes(m['field'] as FieldName) && typeof m['value'] === 'string'
        ? { type: 'change', field: m['field'] as FieldName, value: m['value'] }
        : undefined;
    case 'rendered':
      // Test mode only; recorded as is.
      return typeof m['fields'] === 'object' && m['fields'] !== null
        ? {
            type: 'rendered',
            fields: m['fields'] as Record<FieldName, RenderedField>,
            replaces: String(m['replaces']),
            busy: m['busy'] === true,
            formError: String(m['formError']),
          }
        : undefined;
    default:
      return undefined;
  }
}

/** One open form. */
class NewSessionForm implements vscode.Disposable {
  rendered: RenderedForm | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  /** Messages are handled one at a time, in order (each may await git or the file system). */
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly model: NewSessionFormModel,
    private readonly submit: SubmitPlan,
    private readonly deps: NewSessionFormsDeps,
    private readonly onDispose: () => void,
  ) {
    const nonce = randomBytes(16).toString('base64');
    panel.webview.html = formHtml(
      panel.webview,
      vscode.Uri.joinPath(deps.extensionUri, 'dist'),
      nonce,
    );
    this.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => {
        const msg = parseFormMessage(raw);
        if (!msg) return;
        if (msg.type === 'rendered') {
          const { type: _type, ...rendered } = msg;
          this.rendered = rendered;
          return;
        }
        this.queue = this.queue
          .then(() => this.handle(msg))
          .catch((err: unknown) => {
            deps.log.error(`New Session form: ${errorMessage(err)}`);
          });
      }),
      panel.onDidDispose(() => {
        this.dispose();
      }),
    );
  }

  private post(message: HostMessage): void {
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }

  private sendView(): void {
    this.post({
      type: 'view',
      view: { ...this.model.view(), testMode: this.deps.testMode === true },
    });
  }

  private async handle(msg: Exclude<FormMessage, { type: 'rendered' }>): Promise<void> {
    switch (msg.type) {
      case 'ready':
        this.sendView();
        return;
      case 'change':
        await this.model.change(msg.field, msg.value);
        this.sendView();
        return;
      case 'browse': {
        const folder = await this.deps.prompter().browseFolder('New Session — Working Directory');
        if (!folder) return;
        await this.model.change('folder', folder);
        this.sendView();
        return;
      }
      case 'cancel':
        this.panel.dispose();
        return;
      case 'create': {
        if (!(await this.model.validate())) {
          this.sendView();
          return;
        }
        this.model.setBusy(true);
        this.sendView();
        let started = false;
        try {
          started = await this.submit(this.model.toPlan());
        } catch (err) {
          this.deps.log.error(`New Session failed: ${errorMessage(err)}`);
        }
        if (started) {
          this.panel.dispose();
          return;
        }
        this.model.setBusy(false, 'The session did not start. See the notification for details.');
        this.sendView();
        return;
      }
    }
  }

  /** Test mode: act in the webview like a user would. */
  sendTest(message: Extract<HostMessage, { type: 'testSet' | 'testClick' }>): void {
    this.post(message);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.disposables) d.dispose();
    this.onDispose();
  }
}

/** Opens New Session forms; at most one at a time. */
export class NewSessionForms implements vscode.Disposable {
  private current: NewSessionForm | undefined;

  constructor(private readonly deps: NewSessionFormsDeps) {}

  /**
   * Opens the form (or reveals the open one). With `prefill` (#33) an open form is replaced, since it
   * describes a different session.
   */
  async open(submit: SubmitPlan, prefill?: FormPrefill): Promise<void> {
    if (this.current && !prefill) {
      this.current.panel.reveal();
      return;
    }
    this.current?.panel.dispose();
    const model = new NewSessionFormModel(await this.context(), this.lookups(), prefill);
    await model.init();
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      prefill ? `New Session from ${prefill.replaces.title}` : 'New Session',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.deps.extensionUri, 'dist')],
      },
    );
    const form = new NewSessionForm(panel, model, submit, this.deps, () => {
      if (this.current === form) this.current = undefined;
    });
    this.current = form;
  }

  get isOpen(): boolean {
    return this.current !== undefined;
  }

  /** Test mode: what the open form's webview last reported. */
  rendered(): RenderedForm | undefined {
    return this.current?.rendered;
  }

  /** Test mode: set a field / press a button in the open form's webview. */
  testSet(field: FieldName, value: string): void {
    this.current?.sendTest({ type: 'testSet', field, value });
  }

  testClick(action: 'create' | 'cancel' | 'browse'): void {
    this.current?.sendTest({ type: 'testClick', action });
  }

  private async context() {
    const { registry, store, memory } = this.deps;
    const stored = memory.get(RECENT_HARNESSES_KEY);
    const recent: string[] = [];
    for (const cwd of recentCwds(
      store.topLevel().map((s) => s.record),
      10,
    )) {
      if (recent.length < 5 && (await isDirectory(cwd))) recent.push(cwd);
    }
    return {
      harnesses: registry.getAll(),
      recentHarnesses: Array.isArray(stored)
        ? stored.filter((s): s is string => typeof s === 'string')
        : [],
      workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map((f) => ({
        name: f.name,
        path: f.uri.fsPath,
      })),
      recentFolders: recent,
    };
  }

  private lookups(): FormLookups {
    const { worktrees } = this.deps;
    return {
      repoInfo: (dir) => worktrees.repoInfo(dir),
      branchExists: (root, name) => worktrees.branchExists(root, name),
      isDirectory,
      exists,
      worktreeLocation: (root, branch) =>
        worktreePath(
          vscode.workspace
            .getConfiguration('soliscodeAiCoder')
            .get<string>('worktrees.location', ''),
          root,
          branch,
          os.homedir(),
        ),
      now: this.deps.now ?? (() => new Date()),
    };
  }

  dispose(): void {
    this.current?.panel.dispose();
  }
}
