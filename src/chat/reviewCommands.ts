/**
 * Code review actions (#82): which prompt starts a review on a session. Chosen by the commands the agent
 * advertises, not by harness, so a harness that gains a review command gets it without a code change.
 *
 * Verified 2026-12-09 (docs/STATUS.md → #82):
 * - Codex (`codex-acp` 2.13.0): `/review` (uncommitted), `/review-branch <base branch>`, `/review-commit <sha>`.
 * - Claude Agent (0.116.0): `/code-review [level] [<pr#>|<branch>|<path>]`. A branch target diffs against the
 *   repository's default branch (`main...HEAD`), not the session's base, so only the uncommitted review uses it.
 * - Antigravity (1.5.2): no review command; every review uses the fallback prompt.
 */

export type ReviewTarget =
  | { kind: 'uncommitted' }
  /** `base`: the branch the merge-base was computed against, when there is one. */
  | { kind: 'branch'; mergeBase: string; base?: string | undefined; branch?: string | undefined }
  | { kind: 'commit'; sha: string; subject?: string | undefined };

/** A marker line in the fallback prompt; also how a review turn is recognized again after a reload. */
export const FINDING_FORMAT_INTRO = 'Report each finding in exactly this format:';

const FALLBACK_FORMAT = [
  FINDING_FORMAT_INTRO,
  '',
  '- [P1] <one-line title> — <path>:<line>',
  '  <why it is a problem, and how to fix it>',
  '',
  'Severity: P0 = must fix before merging (data loss, security, crash), P1 = a real bug, P2 = a likely bug or',
  'risky code, P3 = minor. Use paths relative to the working directory. Put the findings first, most severe',
  'first, then one line with your overall verdict. If you find nothing worth fixing, say so. Do not change any',
  'files.',
].join('\n');

function short(sha: string): string {
  return sha.slice(0, 12);
}

/** The review prompt for an agent without a matching review command. */
export function fallbackReviewPrompt(target: ReviewTarget): string {
  let scope: string;
  switch (target.kind) {
    case 'uncommitted':
      scope =
        'Review the uncommitted changes in this working tree (`git diff HEAD`, plus untracked files) for bugs.';
      break;
    case 'branch': {
      const branch = target.branch ? ` on branch \`${target.branch}\`` : '';
      const base = target.base ? ` from \`${target.base}\`` : '';
      scope =
        `Review all changes${branch} since it diverged${base} at commit \`${short(target.mergeBase)}\` ` +
        `(\`git diff ${short(target.mergeBase)}\`: committed and uncommitted, plus untracked files) for bugs.`;
      break;
    }
    case 'commit': {
      const subject = target.subject ? ` ("${target.subject}")` : '';
      scope = `Review commit \`${short(target.sha)}\`${subject} (\`git show ${short(target.sha)}\`) for bugs.`;
      break;
    }
  }
  return `${scope}\n\n${FALLBACK_FORMAT}`;
}

/**
 * The text to submit for a review: the agent's own command when it advertises one that fits the target,
 * else the fallback prompt.
 */
export function reviewPrompt(target: ReviewTarget, commands: readonly { name: string }[]): string {
  const has = (name: string) => commands.some((c) => c.name === name);
  // Codex's set. A lone `review` (a user's own command, say) is not assumed to review the working tree.
  const codex = has('review') && has('review-branch') && has('review-commit');
  switch (target.kind) {
    case 'uncommitted':
      if (codex) return '/review';
      if (has('code-review')) return '/code-review';
      break;
    case 'branch':
      if (codex && target.base) return `/review-branch ${target.base}`;
      break;
    case 'commit':
      if (codex) return `/review-commit ${target.sha}`;
      break;
  }
  return fallbackReviewPrompt(target);
}

const REVIEW_COMMAND = /^\/(review|review-branch|review-commit|code-review|security-review)(\s|$)/;

/** Whether a user prompt asks for a code review, so the answer is parsed for findings. */
export function isReviewPrompt(text: string): boolean {
  const t = text.trimStart();
  return REVIEW_COMMAND.test(t) || t.includes(FINDING_FORMAT_INTRO);
}
