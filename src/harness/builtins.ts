import { type StartPreset } from './startOptions';

export interface BuiltinHarness {
  id: string;
  displayName: string;
  icon: string;
  /** Candidate ACP Registry IDs, in order of preference (the registry uses different IDs than we do). */
  registryIds: string[];
  /** Start presets offered in New Session (#28); settings presets with the same id replace them. */
  presets?: readonly StartPreset[];
}

/** The built-in harnesses (overview D3). Registry IDs verified against the live registry on 2026-12-08. */
export const BUILTIN_HARNESSES: readonly BuiltinHarness[] = [
  {
    id: 'claude-agent',
    displayName: 'Claude Agent',
    icon: 'sparkle',
    registryIds: ['claude-acp'],
    presets: [
      {
        // Claude Agent ACP (≥ 0.115) serves `/remote-control [name]` itself and answers with the session URL.
        // Remote Control ends with the agent process, so it is started again after a reconnect.
        id: 'remote-control',
        label: 'Remote Control',
        description: 'Continue the session from claude.ai or the Claude app (/remote-control)',
        configOptions: [],
        startupCommands: [{ text: '/remote-control', rerunOnReconnect: true }],
      },
    ],
  },
  { id: 'codex', displayName: 'Codex', icon: 'hubot', registryIds: ['codex-acp'] },
  // Replaced Gemini CLI on 2026-12-08 (user decision, overview D3). Distributed as a registry binary only.
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    icon: 'rocket',
    registryIds: ['antigravity-acp'],
  },
];
