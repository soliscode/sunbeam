/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type AuthMethodStore, parseAuthMethods } from '@soliscode/sunbeam-core/acp/authMemory';
import { type KeyValueStore } from '@soliscode/sunbeam-core/model/persistence';

export const AUTH_METHODS_KEY = 'sunbeam.authMethods';

/** The remembered sign-in methods (#13) in a `Memento` (`globalState`). */
export function mementoAuthStore(memento: KeyValueStore): AuthMethodStore {
  const all = () => parseAuthMethods(memento.get(AUTH_METHODS_KEY));
  return {
    all,
    get: (harnessId) => all()[harnessId],
    set: async (harnessId, methodId) => {
      const next = Object.fromEntries(Object.entries(all()).filter(([id]) => id !== harnessId));
      if (methodId !== undefined) next[harnessId] = methodId;
      await memento.update(AUTH_METHODS_KEY, next);
    },
  };
}
