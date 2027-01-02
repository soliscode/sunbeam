/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { leavesBase } from '../util/roots';

/** `p` with its symlinks resolved; its absolute form when it does not exist. */
export async function realpath(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** Whether `p` is `root` or below it (both resolved by the caller). */
export function isInside(root: string, p: string): boolean {
  return !leavesBase(path.relative(root, p));
}
