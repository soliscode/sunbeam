/** How Prompt Library prompts (#131) are shown in the composer's `//` list and the Prompt Library view. Pure. */
import { activePrompts, type EffectiveLibrary, isTransformPrompt } from './libraryModel';
import { type IgnoredPrompt, type LibraryPrompt } from './types';
import { bodySummary } from './variables';

/** Where a prompt comes from, in words. */
export function sourceLabel(p: LibraryPrompt): string {
  switch (p.source) {
    case 'builtin':
      return p.edited ? 'Built-in (edited)' : 'Built-in';
    case 'user':
      return 'User';
    case 'workspace':
      return p.builtinId ? 'Repository (replaces a built-in)' : 'Repository';
  }
}

/** The description, or the start of the body when there is none. */
function promptDescription(p: LibraryPrompt): string {
  return p.description.trim() || bodySummary(p.body);
}

/**
 * The composer's `//` list: the prompts in use, not those hidden by a repository prompt, nor transforms (#134:
 * they need the prompt editor's text).
 */
export function composerPrompts(
  lib: EffectiveLibrary,
): { id: string; name: string; description: string; source: string }[] {
  return activePrompts(lib)
    .filter((p) => !isTransformPrompt(p))
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: promptDescription(p),
      source: sourceLabel(p),
    }));
}

/** A row of the Prompt Library view. */
export interface PromptRow {
  id: string;
  label: string;
  description: string;
  tooltip: string;
  /** Codicon id. */
  icon: string;
  /** `sunbeam.prompt.<source>[.deletable]`, or `sunbeam.prompt.ignored`. */
  contextValue: string;
}

export function promptRow(p: LibraryPrompt, lib: EffectiveLibrary): PromptRow {
  const tags = [
    p.required ? 'required' : undefined,
    p.source === 'builtin' ? (p.edited ? 'built-in, edited' : 'built-in') : undefined,
    p.source === 'user' ? 'user' : undefined,
    p.source === 'workspace' ? 'repository' : undefined,
    Object.keys(p.overrides).length ? `${Object.keys(p.overrides).length} override(s)` : undefined,
  ].filter((t): t is string => t !== undefined);
  const shadow = p.shadowedBy ? lib.prompts.find((q) => q.id === p.shadowedBy) : undefined;
  if (shadow) tags.unshift('replaced by the repository prompt');
  const tooltip = [
    p.name,
    promptDescription(p),
    `From: ${sourceLabel(p)}${p.file ? ` (${p.file})` : ''}`,
    p.required ? 'Required: used by Sunbeam, so it can be edited but not deleted.' : undefined,
    Object.keys(p.overrides).length
      ? `Overrides for: ${Object.keys(p.overrides).join(', ')}`
      : undefined,
    shadow ? `Not used here: the repository prompt "${shadow.name}" replaces it.` : undefined,
  ]
    .filter((l): l is string => l !== undefined && l !== '')
    .join('\n');
  return {
    id: p.id,
    label: p.name,
    description: tags.join(' · '),
    tooltip,
    icon: shadow
      ? 'circle-slash'
      : p.required
        ? 'lock'
        : p.source === 'workspace'
          ? 'repo'
          : p.source === 'user'
            ? 'account'
            : 'book',
    contextValue: `sunbeam.prompt.${p.source}${p.required ? '' : '.deletable'}`,
  };
}

export function ignoredRow(i: IgnoredPrompt): PromptRow {
  return {
    id: `ignored:${i.file}`,
    label: i.name,
    description: 'not used',
    tooltip: `${i.file}\n${i.reason}`,
    icon: 'warning',
    contextValue: 'sunbeam.prompt.ignored',
  };
}
