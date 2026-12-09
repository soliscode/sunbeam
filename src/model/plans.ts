/**
 * Plans the UI shows that the agent has not published as plans (#31). Pure: derived from the store's
 * node, so the views keep reading only from `SessionStore`.
 */
import { type Plan, type PlanEntry, type SessionNode, type ToolCall } from './types';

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

/** A step of a plan: a checklist entry, or an item of a Markdown plan with its nested lines as `detail`. */
export interface PlanStep extends PlanEntry {
  detail?: string | undefined;
}

const NUMBERED_ITEM = /^ {0,3}\d+[.)]\s+(.*)$/;
const TOP_BULLET = /^[-*+]\s+(.*)$/;
const ANY_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const FENCE = /^\s*(?:```|~~~)/;
const CHECKBOX = /^\[([ xX])\]\s+/;

/** Plain text of a Markdown line: no emphasis, code ticks or link targets. */
function plainText(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function itemsMatching(lines: string[], item: RegExp): PlanStep[] {
  const steps: PlanStep[] = [];
  let current: { text: string[]; detail: string[] } | undefined;
  // The item's own text goes on until a blank line or a nested item; after that, indented lines are detail.
  let continuing = false;
  let inFence = false;
  const finish = () => {
    if (!current) return;
    let text = current.text.join(' ').trim();
    const box = CHECKBOX.exec(text);
    if (box) text = text.slice(box[0].length);
    const content = plainText(text);
    if (content)
      steps.push({
        content,
        status: box?.[1]?.toLowerCase() === 'x' ? 'completed' : 'pending',
        ...(current.detail.length ? { detail: current.detail.join('\n') } : {}),
      });
    current = undefined;
  };
  for (const line of lines) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      current?.detail.push(line.trim());
      continuing = false;
      continue;
    }
    if (inFence) {
      current?.detail.push(line);
      continue;
    }
    const match = item.exec(line);
    if (match) {
      finish();
      current = { text: [match[1] ?? ''], detail: [] };
      continuing = true;
      continue;
    }
    if (!current) continue;
    if (line.trim() === '') {
      continuing = false;
      continue;
    }
    if (!/^\s/.test(line)) {
      // Back at the left margin (a heading, a paragraph): the item has ended.
      finish();
      continue;
    }
    if (continuing && !ANY_ITEM.test(line)) current.text.push(line.trim());
    else {
      continuing = false;
      current.detail.push(line.trim());
    }
  }
  finish();
  return steps;
}

/**
 * The steps of a Markdown plan (#49): its numbered items (`1.`, `2)`), or its top-level bullets when it has no
 * numbered ones. Code blocks are skipped. A Markdown plan has no step status of its own: a task-list checkbox
 * (`[x]`) marks a step completed, every other step is pending.
 */
export function markdownSteps(content: string): PlanStep[] {
  const lines = content.split(/\r?\n/);
  const numbered = itemsMatching(lines, NUMBERED_ITEM);
  return numbered.length ? numbered : itemsMatching(lines, TOP_BULLET);
}

/** The steps a plan shows: checklist entries, or the items of a Markdown plan; undefined for other plans. */
export function planSteps(plan: Plan | undefined): PlanStep[] | undefined {
  if (!plan) return undefined;
  if (plan.type === 'items' && 'entries' in plan) return plan.entries;
  if (plan.type === 'markdown' && 'content' in plan) return markdownSteps(plan.content);
  return undefined;
}
