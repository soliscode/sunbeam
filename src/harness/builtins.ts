export interface BuiltinHarness {
  id: string;
  displayName: string;
  icon: string;
  /** Candidate ACP Registry IDs, in order of preference (the registry uses different IDs than we do). */
  registryIds: string[];
}

/** The built-in harnesses (overview D3). Registry IDs verified against the live registry on 2026-12-08. */
export const BUILTIN_HARNESSES: readonly BuiltinHarness[] = [
  { id: 'claude-agent', displayName: 'Claude Agent', icon: 'sparkle', registryIds: ['claude-acp'] },
  { id: 'codex', displayName: 'Codex', icon: 'hubot', registryIds: ['codex-acp'] },
  // Replaced Gemini CLI on 2026-12-08 (user decision, overview D3). Distributed as a registry binary only.
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    icon: 'rocket',
    registryIds: ['antigravity-acp'],
  },
];

export function isBuiltinHarnessId(id: string): boolean {
  return BUILTIN_HARNESSES.some((h) => h.id === id);
}
