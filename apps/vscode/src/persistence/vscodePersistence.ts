/*
 * Copyright 2027 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import {
  type KeyValueStore,
  type SessionPersistence,
} from '@soliscode/sunbeam-core/model/persistence';
import { type Logger } from '@soliscode/sunbeam-core/util/logger';
import { mementoAuthStore } from './authMethodStore';
import { QueuePersistence } from './QueuePersistence';
import { RecordPersistence } from './RecordPersistence';
import { TranscriptCache } from './TranscriptCache';

/**
 * The embedded host's `SessionPersistence` (#410): records and queued prompts in `workspaceState`, remembered sign-in
 * methods in `globalState`, and transcripts as files in `transcriptDir`.
 */
export function createVscodePersistence(options: {
  workspaceState: KeyValueStore;
  globalState: KeyValueStore;
  transcriptDir: string;
  logger: Logger;
}): SessionPersistence {
  const { workspaceState, globalState, transcriptDir, logger } = options;
  return {
    records: new RecordPersistence(workspaceState),
    queues: new QueuePersistence(workspaceState, logger),
    transcripts: new TranscriptCache(transcriptDir, logger),
    authMethods: mementoAuthStore(globalState),
  };
}
