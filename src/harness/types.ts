import { type StartOptionsSpec, type StartPreset } from './startOptions';

/** Where the harness process runs. `session` = the session's cwd (default). */
type CwdPolicy = 'session' | 'workspace' | 'home';

/** `local`: a built-in launched from its locally installed CLI instead of the registry (#150). */
type HarnessSource = 'registry' | 'local' | 'settings' | 'custom';

/** A concrete, launchable process description. Args and env values may contain templates. */
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string> | undefined;
  cwdPolicy: CwdPolicy;
}

/** A registry `binary` distribution that must be downloaded before it can be launched. */
export interface BinaryInstall {
  archiveUrl: string;
  sha256?: string | undefined;
  /** Command path relative to the extracted archive root (e.g. `./claude-agent-acp`). */
  cmd: string;
  args: string[];
  env?: Record<string, string> | undefined;
}

export type DistributionKind = 'npx' | 'uvx' | 'binary';

interface RegistryInfo {
  /** ID of the agent in the ACP Registry (differs from our harness ID). */
  agentId: string;
  version?: string | undefined;
  description?: string | undefined;
  iconUrl?: string | undefined;
  distributionKind?: DistributionKind | undefined;
}

/**
 * Opaque descriptor for a local model provider (Harbor/MLX/Ollama next wave). Passed through untouched;
 * no logic in the extension depends on its contents yet.
 */
type ModelProviderDescriptor = Record<string, unknown>;

export interface HarnessDefinition {
  id: string;
  displayName: string;
  /** Codicon ID or an icon URL/path. */
  icon?: string | undefined;
  source: HarnessSource;
  /** Undefined when the harness cannot be launched (see `launchError`) or needs a binary install first. */
  launch?: LaunchSpec | undefined;
  /** Set when the launch spec comes from a registry binary that must be installed first. */
  install?: BinaryInstall | undefined;
  /** Human-readable reason why the harness cannot be launched as-is. */
  launchError?: string | undefined;
  protocolPreference?: 1 | 2 | undefined;
  modelProvider?: ModelProviderDescriptor | undefined;
  registry?: RegistryInfo | undefined;
  /** Start options applied to every new session (#28). */
  startDefaults?: StartOptionsSpec | undefined;
  /** Named start options offered in New Session (#28): built-in ones, then the settings' (same id replaces). */
  startPresets?: StartPreset[] | undefined;
  /**
   * Overrides `sunbeam.agentInstructions` for this harness (#55); `""` turns them off. Undefined: use the
   * global setting.
   */
  agentInstructions?: string | undefined;
}

/** One entry of the `sunbeam.harnesses` setting. */
export interface HarnessSetting {
  id: string;
  displayName?: string | undefined;
  icon?: string | undefined;
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  cwdPolicy?: CwdPolicy | undefined;
  protocolPreference?: 1 | 2 | undefined;
  modelProvider?: ModelProviderDescriptor | undefined;
  /** Raw (validated by `parseStartOptions`). */
  startOptions?: unknown;
  /** Raw (validated by `parseStartPresets`). */
  presets?: unknown;
  /** Raw: a string, else ignored with a warning (#55). */
  agentInstructions?: unknown;
}

// ---- ACP Registry JSON (v1) — shape verified against the live registry on 2026-12-08 ----

interface RegistryPackageDistribution {
  package: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

interface RegistryBinaryTarget {
  archive: string;
  cmd: string;
  sha256?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version?: string | undefined;
  description?: string | undefined;
  icon?: string | undefined;
  distribution?: {
    npx?: RegistryPackageDistribution | undefined;
    uvx?: RegistryPackageDistribution | undefined;
    binary?: Record<string, RegistryBinaryTarget> | undefined;
    [kind: string]: unknown;
  };
}

export interface RegistryDocument {
  version?: string | undefined;
  agents: RegistryAgent[];
}
