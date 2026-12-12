import os from 'node:os';
import * as vscode from 'vscode';
import { errorMessage, type Logger } from '../util/logger';
import { ensureBinaryInstalled } from './binaryInstaller';
import { BUILTIN_HARNESSES } from './builtins';
import { detectLocalCommands } from './localCli';
import { RegistryCache, type RegistryResult } from './registryCache';
import { buildHarnessDefinitions, describeLaunch, expandLaunch, platformKey } from './resolve';
import { type HarnessDefinition, type LaunchSpec } from './types';

const DEFAULT_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

const CONFIGURE_COMMAND_ACTION = 'Configure command…';

/** Thrown when a harness cannot be launched; callers show it with a "Configure command…" action. */
class HarnessLaunchError extends Error {
  constructor(
    readonly harnessId: string,
    message: string,
  ) {
    super(message);
    this.name = 'HarnessLaunchError';
  }
}

/** Built-in harnesses from the ACP Registry merged with the `sunbeam.harnesses` setting. */
export class HarnessRegistry implements vscode.Disposable {
  private readonly cache: RegistryCache;
  private registry?: RegistryResult;
  private testRegistry: RegistryResult | undefined;
  private definitions: HarnessDefinition[] = [];
  /**
   * Harness ID → detected local CLI path (#150); re-detected on every registry refresh and when the workspace
   * becomes trusted. Empty in Restricted Mode: detection runs the CLI.
   */
  private localCommands: Record<string, string> = {};
  /** Only the newest detection's result is kept (a refresh may overlap a trust grant). */
  private detectionSeq = 0;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly disposables: { dispose(): void }[] = [this.emitter];

  constructor(
    private readonly storageDir: string,
    private readonly logger: Logger,
  ) {
    this.cache = new RegistryCache(storageDir);
    this.rebuild();
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sunbeam.harnesses')) this.rebuild();
        if (e.affectsConfiguration('sunbeam.registryUrl')) void this.refresh(true);
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        void this.detectLocalCommands().then(() => {
          this.rebuild();
        });
      }),
    );
  }

  /** Loads the registry (cache first, network at most daily) and detects local CLIs. Never throws. */
  async refresh(force = false): Promise<RegistryResult> {
    if (this.testRegistry) {
      this.registry = this.testRegistry;
      this.rebuild();
      return this.testRegistry;
    }
    const url = vscode.workspace
      .getConfiguration('sunbeam')
      .get<string>('registryUrl', DEFAULT_REGISTRY_URL);
    const [result] = await Promise.all([
      this.cache.get(url, { force }),
      this.detectLocalCommands(),
    ]);
    // A test registry set while this fetch ran wins.
    const pinned = this.pinnedRegistry();
    if (pinned) return pinned;
    if (result.error) this.logger.warn(result.error + (result.doc ? ' (using cached copy)' : ''));
    else
      this.logger.info(
        `ACP Registry loaded${result.fromCache ? ' from cache' : ''} (${result.doc?.agents.length} agents)`,
      );
    if (result.doc?.skipped)
      this.logger.warn(
        `ACP Registry: ${result.doc.skipped} record(s) without a string id or name were left out`,
      );
    this.registry = result;
    this.rebuild();
    return result;
  }

  /**
   * Detects local CLIs (#150). The capability probe runs an executable found on PATH, so it is skipped in
   * Restricted Mode like any agent launch; the trust grant runs it again. Never throws.
   */
  private async detectLocalCommands(): Promise<void> {
    const seq = ++this.detectionSeq;
    const found = vscode.workspace.isTrusted
      ? await detectLocalCommands(BUILTIN_HARNESSES, {
          pathEnv: process.env['PATH'],
          userHome: os.homedir(),
          platform: process.platform,
        })
      : {};
    if (seq !== this.detectionSeq) return;
    this.localCommands = found;
    for (const [id, command] of Object.entries(found))
      this.logger.info(`Using the local CLI for ${id}: ${command}`);
  }

  /**
   * Tests: uses `doc` as the loaded registry from now on (no network; `refresh` keeps it). Undefined goes back to
   * the real registry.
   */
  useRegistryForTests(doc: RegistryResult['doc'] | undefined): void {
    this.testRegistry = doc && { doc, fetchedAt: Date.now(), fromCache: false };
    if (this.testRegistry) {
      this.registry = this.testRegistry;
      this.rebuild();
    } else void this.refresh(true);
  }

  /** Read through a call: `refresh` checks it again after awaiting the fetch. */
  private pinnedRegistry(): RegistryResult | undefined {
    return this.testRegistry;
  }

  get registryStatus(): RegistryResult | undefined {
    return this.registry;
  }

  private rebuild(): void {
    const settings = vscode.workspace.getConfiguration('sunbeam').get<unknown[]>('harnesses', []);
    this.definitions = buildHarnessDefinitions(
      this.registry?.doc,
      Array.isArray(settings) ? settings : [],
      platformKey(process.platform, process.arch),
      (message) => {
        this.logger.warn(`Invalid setting: ${message}`);
      },
      this.localCommands,
    );
    this.emitter.fire();
  }

  /**
   * The harnesses `settings` would give (#160 review: Manage Harnesses edits the user list, which a workspace list
   * may replace): same registry, platform and local CLIs, no warnings logged.
   */
  definitionsFor(settings: readonly unknown[]): HarnessDefinition[] {
    return buildHarnessDefinitions(
      this.registry?.doc,
      settings,
      platformKey(process.platform, process.arch),
      () => undefined,
      this.localCommands,
    );
  }

  getAll(): readonly HarnessDefinition[] {
    return this.definitions;
  }

  /** The harnesses new sessions may use: all but those disabled in the settings (#160). */
  getEnabled(): readonly HarnessDefinition[] {
    return this.definitions.filter((d) => !d.disabled);
  }

  /** Why `id` may not start a new session (#160), else undefined. Unknown ids are left to the launch. */
  startBlocked(id: string): string | undefined {
    const def = this.get(id);
    return def?.disabled
      ? `${def.displayName} is disabled. Turn it on in Manage Harnesses to start new sessions with it.`
      : undefined;
  }

  get(id: string): HarnessDefinition | undefined {
    return this.definitions.find((d) => d.id === id);
  }

  describe(def: HarnessDefinition): string {
    return describeLaunch(def);
  }

  /**
   * Returns a concrete, template-expanded launch spec, installing a registry binary first if needed.
   * @throws HarnessLaunchError when the harness cannot be launched.
   */
  async prepareLaunch(def: HarnessDefinition, sessionCwd: string | undefined): Promise<LaunchSpec> {
    let spec = def.launch;
    const install = def.install;
    if (!spec && install) {
      try {
        spec = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Installing ${def.displayName}…`,
          },
          () =>
            ensureBinaryInstalled(
              this.storageDir,
              def.registry?.agentId ?? def.id,
              def.registry?.version,
              install,
            ),
        );
      } catch (err) {
        throw new HarnessLaunchError(
          def.id,
          `Could not install ${def.displayName}: ${errorMessage(err)}`,
        );
      }
    }
    if (!spec) {
      throw new HarnessLaunchError(
        def.id,
        def.launchError ?? `${def.displayName} has no launch command.`,
      );
    }
    return expandLaunch(spec, {
      userHome: os.homedir(),
      workspaceFolder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      cwd: sessionCwd,
      env: process.env,
    });
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

/** Shows a launch error with a "Configure command…" action that opens the harness setting. */
export async function showLaunchError(err: unknown): Promise<void> {
  const message = errorMessage(err);
  const choice = await vscode.window.showErrorMessage(message, CONFIGURE_COMMAND_ACTION);
  if (choice === CONFIGURE_COMMAND_ACTION) {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'sunbeam.harnesses');
  }
}
