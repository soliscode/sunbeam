/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type StatusLetter } from '@soliscode/sunbeam-core/git/mergeBase';

/**
 * Maps the Git extension's `Status` enum (numeric, see vendor/git.d.ts — const enums are not importable
 * under `isolatedModules`) to a status letter.
 */
export function statusLetter(status: number): StatusLetter {
  switch (status) {
    case 1: // INDEX_ADDED
    case 9: // INTENT_TO_ADD
    case 13: // ADDED_BY_THEM
    case 16: // BOTH_ADDED
      return 'A';
    case 2: // INDEX_DELETED
    case 6: // DELETED
    case 14: // DELETED_BY_US
    case 15: // DELETED_BY_THEM
    case 17: // BOTH_DELETED
      return 'D';
    case 3: // INDEX_RENAMED
    case 10: // INTENT_TO_RENAME
      return 'R';
    case 4: // INDEX_COPIED
      return 'C';
    case 7: // UNTRACKED
      return 'U';
    default:
      return 'M';
  }
}
