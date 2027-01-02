/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import type * as vscode from 'vscode';
import { SessionGitService, type SessionGit } from '@soliscode/sunbeam-core/git/SessionGitService';
import { type SessionStore } from '@soliscode/sunbeam-core/model/SessionStore';
import { type Logger } from '@soliscode/sunbeam-core/util/logger';
import { type VscodeGitProvider } from './VscodeGitProvider';

/** Git for the panels and links (overview §7): the core's queries, plus documents of files at a ref. */
export interface GitService extends SessionGit {
  toGitUri(file: string, ref: string): vscode.Uri;
}

export class VscodeGitService extends SessionGitService implements GitService {
  constructor(
    store: SessionStore,
    private readonly vscodeGit: VscodeGitProvider,
    logger: Logger,
  ) {
    super(store, vscodeGit, logger);
  }

  toGitUri(file: string, ref: string): vscode.Uri {
    return this.vscodeGit.toGitUri(file, ref);
  }
}
