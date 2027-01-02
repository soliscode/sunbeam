/*
 * Copyright 2027 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import type * as vscode from 'vscode';
import { type SecretStore } from '@soliscode/sunbeam-core/util/secretStore';

/** VS Code's `SecretStorage` as the core's `SecretStore`. */
export function vscodeSecretStore(secrets: vscode.SecretStorage): SecretStore {
  return {
    get: (key) => secrets.get(key),
    store: (key, value) => secrets.store(key, value),
    delete: (key) => secrets.delete(key),
    onDidChange: (listener) =>
      secrets.onDidChange((e) => {
        listener(e.key);
      }),
  };
}
