import { type ReportedState, type RunState } from './types';

const KNOWN: ReadonlySet<string> = new Set(['running', 'idle', 'requires_action', 'unknown']);

export interface StateInput {
  kind: 'session' | 'subagent';
  /** Whether the connection of the session tree is alive. */
  connected: boolean;
  /** Pending permission / elicitation requests targeting this session. */
  pendingRequests: number;
  /** v1 top-level: a `session/prompt` is in flight. */
  promptInFlight?: boolean | undefined;
  /** v2 `state_update` (top-level) or `subagent_update.state` (subagent). */
  reportedState?: ReportedState | undefined;
}

/**
 * Overview §3.6 / phase-2 §3:
 * - disconnected → `unknown` (never present an earlier running state as confirmed);
 * - a pending permission/elicitation for this session → `requires_action`;
 * - top-level: reported v2 state if known, else v1 derivation (prompt in flight → running, else idle);
 * - subagent: reported state, or `undefined` when none was reported ("—", not running).
 * Unknown reported state values are ignored (falls back as if nothing was reported).
 */
export function deriveState(input: StateInput): RunState | undefined {
  if (!input.connected) return 'unknown';
  if (input.pendingRequests > 0) return 'requires_action';
  const reported =
    input.reportedState && KNOWN.has(input.reportedState.state)
      ? (input.reportedState.state as RunState)
      : undefined;
  if (input.kind === 'subagent') return reported;
  if (reported) return reported;
  return input.promptInFlight ? 'running' : 'idle';
}

const PRIORITY: Record<RunState, number> = { requires_action: 4, running: 3, idle: 2, unknown: 1 };

/** Most urgent state: `requires_action` > `running` > `idle` > `unknown`; undefined states are ignored. */
export function mostUrgent(states: Iterable<RunState | undefined>): RunState | undefined {
  let best: RunState | undefined;
  for (const s of states) {
    if (s && (!best || PRIORITY[s] > PRIORITY[best])) best = s;
  }
  return best;
}
