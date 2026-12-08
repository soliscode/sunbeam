import * as vscode from 'vscode';
import { type PickItem } from './sessionPresentation';

/**
 * Returned by a step of a multi-step flow when the user pressed the Back button. A registered symbol, so the
 * extension and separately bundled tests share it.
 */
export const BACK: unique symbol = Symbol.for('soliscodeAiCoder.back');
export type Back = typeof BACK;

/** A step of a multi-step QuickPick flow (`step` is 1-based; Back is offered from step 2). */
export interface StepOptions {
  title: string;
  step: number;
  totalSteps: number;
  placeholder?: string | undefined;
}

export interface StepInputOptions extends StepOptions {
  value?: string | undefined;
  prompt?: string | undefined;
  /** Validation message shown when the step opens (e.g. "branch already exists"). */
  error?: string | undefined;
  /** Live validation: a message blocks accepting the value. */
  validate?: ((value: string) => string | undefined) | undefined;
}

/**
 * User prompts used by the panel commands. The VS Code implementation shows QuickPicks/InputBoxes/modal
 * confirmations; integration tests substitute a scripted prompter (the QuickPick contents themselves come
 * from pure functions that are unit-tested).
 */
export interface Prompter {
  pick(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem | undefined>;
  input(options: { title: string; value?: string; prompt?: string }): Promise<string | undefined>;
  /** Modal confirmation; resolves true only when the user chose `action`. */
  confirm(message: string, detail: string, action: string): Promise<boolean>;
  /** Modal choice between several actions; undefined when cancelled. */
  choose(message: string, detail: string, actions: string[]): Promise<string | undefined>;
  /** Multi-select QuickPick; items with `picked` start selected. Undefined when cancelled. */
  pickMany(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem[] | undefined>;
  /** One step of a multi-step flow; the item with `picked` is the active one. */
  stepPick(items: PickItem[], options: StepOptions): Promise<PickItem | Back | undefined>;
  stepInput(options: StepInputOptions): Promise<string | Back | undefined>;
  /** Folder dialog. */
  browseFolder(title: string): Promise<string | undefined>;
}

function quickPickItems(items: PickItem[]): (vscode.QuickPickItem & { item: PickItem })[] {
  return items.map((item) => ({
    label: item.label,
    ...(item.separator ? { kind: vscode.QuickPickItemKind.Separator } : {}),
    ...(item.description ? { description: item.description } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    ...(item.picked ? { picked: true } : {}),
    item,
  }));
}

export class VscodePrompter implements Prompter {
  async pick(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem | undefined> {
    const picked = await vscode.window.showQuickPick(quickPickItems(items), {
      title: options.title,
      ...(options.placeholder ? { placeHolder: options.placeholder } : {}),
    });
    return picked?.item;
  }

  input(options: { title: string; value?: string; prompt?: string }): Promise<string | undefined> {
    return Promise.resolve(
      vscode.window.showInputBox({
        title: options.title,
        ...(options.value !== undefined ? { value: options.value } : {}),
        ...(options.prompt ? { prompt: options.prompt } : {}),
      }),
    );
  }

  async confirm(message: string, detail: string, action: string): Promise<boolean> {
    const choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, action);
    return choice === action;
  }

  async choose(message: string, detail: string, actions: string[]): Promise<string | undefined> {
    return vscode.window.showWarningMessage(message, { modal: true, detail }, ...actions);
  }

  async pickMany(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem[] | undefined> {
    const picked = await vscode.window.showQuickPick(quickPickItems(items), {
      title: options.title,
      canPickMany: true,
      ...(options.placeholder ? { placeHolder: options.placeholder } : {}),
    });
    return picked?.map((p) => p.item);
  }

  stepPick(items: PickItem[], options: StepOptions): Promise<PickItem | Back | undefined> {
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { item: PickItem }>();
    qp.title = options.title;
    qp.step = options.step;
    qp.totalSteps = options.totalSteps;
    qp.placeholder = options.placeholder;
    qp.ignoreFocusOut = true;
    qp.items = quickPickItems(items);
    const active = qp.items.find((i) => i.item.picked && !i.item.separator);
    if (active) qp.activeItems = [active];
    if (options.step > 1) qp.buttons = [vscode.QuickInputButtons.Back];
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: PickItem | Back | undefined) => {
        if (done) return;
        done = true;
        resolve(value);
        qp.dispose();
      };
      qp.onDidTriggerButton((b) => {
        if (b === vscode.QuickInputButtons.Back) finish(BACK);
      });
      qp.onDidAccept(() => {
        finish(qp.selectedItems[0]?.item);
      });
      qp.onDidHide(() => {
        finish(undefined);
      });
      qp.show();
    });
  }

  stepInput(options: StepInputOptions): Promise<string | Back | undefined> {
    const box = vscode.window.createInputBox();
    box.title = options.title;
    box.step = options.step;
    box.totalSteps = options.totalSteps;
    box.ignoreFocusOut = true;
    if (options.value !== undefined) box.value = options.value;
    if (options.prompt) box.prompt = options.prompt;
    if (options.placeholder) box.placeholder = options.placeholder;
    box.validationMessage = options.error;
    if (options.step > 1) box.buttons = [vscode.QuickInputButtons.Back];
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: string | Back | undefined) => {
        if (done) return;
        done = true;
        resolve(value);
        box.dispose();
      };
      box.onDidChangeValue((v) => {
        box.validationMessage = options.validate?.(v);
      });
      box.onDidTriggerButton((b) => {
        if (b === vscode.QuickInputButtons.Back) finish(BACK);
      });
      box.onDidAccept(() => {
        const problem = options.validate?.(box.value);
        if (problem) box.validationMessage = problem;
        else finish(box.value);
      });
      box.onDidHide(() => {
        finish(undefined);
      });
      box.show();
    });
  }

  async browseFolder(title: string): Promise<string | undefined> {
    const uris = await vscode.window.showOpenDialog({
      title,
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: 'Use as Working Directory',
    });
    return uris?.[0]?.fsPath;
  }
}
