import * as vscode from 'vscode';
import { errorMessage } from '../util/logger';
import { type AcpConnection, type AuthHandler } from './AcpConnection';
import { type AuthMethodInfo } from './types';

const CONTINUE = 'I have logged in';

/**
 * Lets the user pick one of the agent's auth methods. `agent` methods call `authenticate` / `auth/login`;
 * `terminal` methods run the agent's own login flow in a VS Code terminal. Credentials never pass through us.
 */
export const quickPickAuthHandler: AuthHandler = async (connection, methods) => {
  const picked = await vscode.window.showQuickPick(
    methods.map((m) => ({
      label: m.name,
      ...(m.type === 'terminal' ? { description: 'in a terminal' } : {}),
      ...(m.description ? { detail: m.description } : {}),
      method: m,
    })),
    {
      title: `${connection.displayName} requires authentication`,
      placeHolder: 'Choose how to sign in',
      ignoreFocusOut: true,
    },
  );
  if (!picked) return false;
  return runAuthMethod(connection, picked.method);
};

async function runAuthMethod(connection: AcpConnection, method: AuthMethodInfo): Promise<boolean> {
  if (method.type === 'terminal') {
    const launch = connection.launch;
    const terminal = vscode.window.createTerminal({
      name: `${connection.displayName}: ${method.name}`,
      shellPath: launch.command,
      shellArgs: [...launch.args, ...(method.args ?? [])],
      cwd: connection.processCwd,
      env: { ...launch.env, ...method.env },
    });
    terminal.show();
    const choice = await vscode.window.showInformationMessage(
      `Complete "${method.name}" in the terminal, then continue.`,
      CONTINUE,
    );
    return choice === CONTINUE;
  }
  if (method.type !== 'agent') {
    void vscode.window.showErrorMessage(`Unsupported authentication method type "${method.type}".`);
    return false;
  }
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Signing in to ${connection.displayName}…`,
      },
      () => connection.authenticate(method.id),
    );
    return true;
  } catch (err) {
    void vscode.window.showErrorMessage(`Authentication failed: ${errorMessage(err)}`);
    return false;
  }
}
