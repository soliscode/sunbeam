import * as vscode from 'vscode';
import { type PickItem } from './sessionPresentation';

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
}

export class VscodePrompter implements Prompter {
  async pick(
    items: PickItem[],
    options: { title: string; placeholder?: string },
  ): Promise<PickItem | undefined> {
    const quickPickItems = items.map((item) => ({
      label: item.label,
      ...(item.separator ? { kind: vscode.QuickPickItemKind.Separator } : {}),
      ...(item.description ? { description: item.description } : {}),
      ...(item.picked ? { picked: true } : {}),
      item,
    }));
    const picked = await vscode.window.showQuickPick(quickPickItems, {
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
}
