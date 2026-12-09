/**
 * Plans the UI shows that the agent has not published as plans (#31). Pure: derived from the store's
 * node, so the views keep reading only from `SessionStore`.
 */
import { type Plan, type SessionNode, type ToolCall } from './types';

/** Plan id prefix of a proposed plan; the rest is the tool call id. */
const PROPOSED_PLAN_PREFIX = 'proposed:';

/** A markdown plan (the shape of a proposed plan). */
export type MarkdownPlan = Extract<Plan, { type: 'markdown' }>;

const FINISHED = new Set(['completed', 'failed', 'cancelled']);

export function isProposedPlanId(planId: string): boolean {
  return planId.startsWith(PROPOSED_PLAN_PREFIX);
}

/** The plan text of a plan-mode exit (`switch_mode` with a `plan` input), if the tool call is one. */
function planText(tc: ToolCall): string | undefined {
  if (tc.kind !== 'switch_mode') return undefined;
  const input = tc.rawInput;
  if (typeof input !== 'object' || input === null) return undefined;
  const plan = (input as Record<string, unknown>)['plan'];
  return typeof plan === 'string' && plan.trim() !== '' ? plan.trim() : undefined;
}

/**
 * The draft plan that waits for the user's approval. Claude Agent ACP sends a plan-mode plan only in
 * its ExitPlanMode tool call ("Approve Plan", kind `switch_mode`, the text in `rawInput.plan`) until it
 * is approved; then it publishes it as a plan of its own. The tool call is open only while it waits:
 * approval completes it, rejection fails it. A turn that ended leaves nothing to approve.
 */
export function proposedPlan(node: SessionNode): MarkdownPlan | undefined {
  if (node.state !== 'running' && node.state !== 'requires_action') return undefined;
  let found: MarkdownPlan | undefined;
  for (const tc of node.toolCalls.values()) {
    if (tc.status && FINISHED.has(tc.status)) continue;
    const content = planText(tc);
    // The latest open one wins (tool calls are kept in arrival order).
    if (content)
      found = { planId: PROPOSED_PLAN_PREFIX + tc.toolCallId, type: 'markdown', content };
  }
  return found;
}

/** A plan of the node by id: one the agent sent, or the proposed plan. */
export function findPlan(node: SessionNode | undefined, planId: string): Plan | undefined {
  if (!node) return undefined;
  const plan = node.plans.get(planId);
  if (plan || !isProposedPlanId(planId)) return plan;
  const proposed = proposedPlan(node);
  return proposed?.planId === planId ? proposed : undefined;
}
