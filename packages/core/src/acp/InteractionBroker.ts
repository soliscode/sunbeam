/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import {
  type ElicitationRequest,
  type ElicitationResult,
  type PermissionOutcome,
  type PermissionRequest,
} from './types';

/**
 * Where a connection takes its agent → user requests: `PendingInteractions` (the user answers through a client) or
 * `ProbeInteractionBroker` (nobody is asked). Implementations must resolve (never reject) when `signal` aborts:
 * permission → `cancelled`, elicitation → `cancel`. Permissions are never auto-approved.
 */
export interface InteractionBroker {
  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome>;
  elicit(request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult>;
  /** Notification that a URL-mode elicitation finished on the agent side. */
  elicitationComplete?(elicitationId: string): void;
}

/** Resolves when `signal` aborts (or immediately if already aborted). */
export function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else
      signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
  });
}
