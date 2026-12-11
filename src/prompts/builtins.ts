/**
 * The prompts Sunbeam ships (#131). Required ones power the Review actions (#82) and cannot be deleted; users can
 * edit all of them, and an edited built-in keeps the user's text when these defaults change.
 */
import { type PromptContent } from './types';

export interface BuiltinPrompt extends PromptContent {
  id: string;
  required: boolean;
}

/** The built-in transform the prompt editor's Improve button runs by default (#134). */
export const IMPROVE_PROMPT_ID = 'improve-prompt';

/** Ids of the prompts the Review actions send. */
export const REVIEW_PROMPT_IDS = {
  uncommitted: 'review-uncommitted',
  branch: 'review-branch',
  commit: 'review-commit',
  file: 'review-file',
} as const;

export const BUILTIN_PROMPTS: readonly BuiltinPrompt[] = [
  {
    id: REVIEW_PROMPT_IDS.uncommitted,
    name: 'Review uncommitted changes',
    description: 'Review the working tree changes (staged, unstaged and untracked) for bugs',
    body:
      'Review the uncommitted changes in this working tree (`git diff HEAD`, plus untracked files) for bugs.\n\n' +
      '{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: REVIEW_PROMPT_IDS.branch,
    name: 'Review branch',
    description: "Review all of the branch's changes since it diverged from its base",
    body:
      'Review all changes on branch `{{branch}}` since it diverged from `{{base}}` at commit `{{mergeBase}}` ' +
      '(`git diff {{mergeBase}}`: committed and uncommitted, plus untracked files) for bugs.\n\n{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: REVIEW_PROMPT_IDS.commit,
    name: 'Review commit',
    description: 'Review one commit for bugs',
    body: 'Review commit `{{commit}}` (`git show {{commit}}`) for bugs.\n\n{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: REVIEW_PROMPT_IDS.file,
    name: 'Review file',
    description: 'Review one file for bugs',
    body:
      'Review the file `{{file}}` for bugs: read the whole file, and the code it calls where needed.\n\n' +
      '{{findings}}\n',
    overrides: {},
    required: true,
  },
  {
    id: 'review-project',
    name: 'Review project',
    description: 'Review the whole project: architecture, bugs, risky code and missing tests',
    body:
      'Review this project as a whole. Look at its structure and architecture, then for bugs, risky code, ' +
      'security problems and important gaps in the tests. Focus on what matters most; skip style nits.\n\n' +
      '{{findings}}\n',
    overrides: {},
    required: false,
  },
  {
    id: IMPROVE_PROMPT_ID,
    name: 'Improve prompt',
    description:
      'Rewrite the prompt editor text into a clearer, more complete prompt for a coding agent',
    body:
      'Improve the prompt below, which I am about to send to an AI coding agent working in this repository. ' +
      'Make it clear, specific and complete: state the goal, the relevant files or code, constraints, edge ' +
      'cases and how to check the result. Keep my intent, language and any details I gave; do not invent ' +
      'requirements. Look at the code if it helps you be specific, but do not modify any files.\n\n' +
      '<prompt>\n{{input}}\n</prompt>\n',
    overrides: {},
    required: false,
  },
];
