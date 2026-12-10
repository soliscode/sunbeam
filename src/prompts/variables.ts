/**
 * Prompt variables (#131): `{{name}}` placeholders that Sunbeam fills when a prompt is used. Pure.
 *
 * `{{findings}}` expands to the findings-format block of the code review (#82). A prompt that uses it is a review
 * turn: the block's first line is how the reply is recognized for finding cards, also after a reload.
 */

/** The findings block's first line; also how a review turn is recognized again after a reload. */
export const FINDING_FORMAT_INTRO = 'Report each finding in exactly this format:';

export const FINDINGS_BLOCK = [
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

/** The variables Sunbeam knows, in the order the editor lists them. */
export const PROMPT_VARIABLES = [
  { name: 'branch', description: "The session's current branch" },
  {
    name: 'base',
    description:
      'The base branch the changes are compared with (the merge-base commit when there is none)',
  },
  {
    name: 'mergeBase',
    description: 'The merge-base commit (short SHA) of the branch and its base',
  },
  { name: 'commit', description: 'A commit (short SHA); asks which one when it is not given' },
  {
    name: 'file',
    description: "A file relative to the session's folder: the clicked or active file, else asks",
  },
  { name: 'selection', description: "The active editor's selected text" },
  {
    name: 'findings',
    description: 'How to report review findings; marks the prompt as a code review',
  },
] as const;

export type PromptVariable = (typeof PROMPT_VARIABLES)[number]['name'];

const KNOWN = new Set<string>(PROMPT_VARIABLES.map((v) => v.name));
const PLACEHOLDER = /\{\{\s*([A-Za-z][\w]*)\s*\}\}/g;

function isPromptVariable(name: string): name is PromptVariable {
  return KNOWN.has(name);
}

/** The known variables `text` uses, each once, in order of first use. Unknown `{{…}}` are plain text. */
export function usedVariables(text: string): PromptVariable[] {
  const used: PromptVariable[] = [];
  for (const m of text.matchAll(PLACEHOLDER)) {
    const name = m[1] ?? '';
    if (isPromptVariable(name) && !used.includes(name)) used.push(name);
  }
  return used;
}

/**
 * Replaces the known variables with their values. `{{findings}}` is always known; others missing from `values`
 * stay as typed (callers resolve every used variable first). Unknown `{{…}}` stay as typed.
 */
export function expandVariables(
  text: string,
  values: Partial<Record<PromptVariable, string>>,
): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    if (!isPromptVariable(name)) return whole;
    if (name === 'findings') return FINDINGS_BLOCK;
    const value = values[name];
    return value ?? whole;
  });
}

/** The start of a body for the picker when a prompt has no description: its first non-empty line, shortened. */
export function bodySummary(body: string, max = 120): string {
  const line =
    body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l !== '') ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}
