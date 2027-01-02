/*
 * Copyright 2027 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type Event } from './emitter';

/**
 * Secrets, such as the tokens of MCP servers that sign in with OAuth (decision record 0002 §3). Each host has a
 * permanent implementation: VS Code's `SecretStorage` in the extension, the OS keychain in the server.
 */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
  /** Fires with the key of a secret that changed, here or in another window. */
  readonly onDidChange: Event<string>;
}
