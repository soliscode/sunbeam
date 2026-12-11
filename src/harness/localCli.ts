import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type BuiltinHarness, type LocalCli } from './builtins';

/** How long the capability probe (e.g. `agy acp --help`) may take before the CLI counts as unusable. */
const PROBE_TIMEOUT_MS = 5000;

export interface FindExecutableOptions {
  /** The `PATH` value to search. */
  pathEnv: string | undefined;
  /** Extra directories searched after `PATH`, e.g. the installer default `~/.local/bin`. */
  extraDirs: readonly string[];
  platform: NodeJS.Platform;
  /** True when `file` exists and can be executed. */
  isExecutable: (file: string) => Promise<boolean>;
}

/**
 * True for a directory that names the same place from any working directory. Relative entries (`.`,
 * `node_modules/.bin`) are not, and on Windows neither are drive-relative ones (`\\tools` resolves against the
 * current drive): the probe and the agent launch run in different directories, and the folder may be untrusted.
 */
function isFullyQualified(dir: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32'
    ? /^([A-Za-z]:[\\/]|\\\\[^\\])/.test(dir)
    : path.posix.isAbsolute(dir);
}

/**
 * First executable named `name` on `PATH`, then in `extraDirs` (`name.exe` on Windows). Only fully qualified
 * directories are searched (`isFullyQualified`), so the result is an absolute path.
 */
export async function findExecutable(
  name: string,
  opts: FindExecutableOptions,
): Promise<string | undefined> {
  const sep = opts.platform === 'win32' ? ';' : ':';
  const paths = opts.platform === 'win32' ? path.win32 : path.posix;
  const file = opts.platform === 'win32' ? `${name}.exe` : name;
  const dirs = [...(opts.pathEnv ?? '').split(sep), ...opts.extraDirs].filter((d) =>
    isFullyQualified(d, opts.platform),
  );
  for (const dir of new Set(dirs)) {
    const candidate = paths.join(dir, file);
    if (await opts.isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    await fs.access(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Runs `command args` and resolves true when it exits 0 within the timeout. Never rejects. */
function probe(command: string, args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: PROBE_TIMEOUT_MS, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

export interface DetectLocalCommandsOptions {
  pathEnv: string | undefined;
  userHome: string;
  platform: NodeJS.Platform;
  /** Overridable for tests. */
  isExecutable?: (file: string) => Promise<boolean>;
  /** Overridable for tests. */
  probe?: (command: string, args: readonly string[]) => Promise<boolean>;
}

/**
 * Finds the local CLIs that built-in harnesses prefer over their registry distribution (#150).
 * Returns harness ID → absolute path of a CLI that passed its capability probe. Never throws.
 */
export async function detectLocalCommands(
  builtins: readonly Pick<BuiltinHarness, 'id' | 'localCli'>[],
  opts: DetectLocalCommandsOptions,
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  await Promise.all(
    builtins.map(async (b) => {
      const cli: LocalCli | undefined = b.localCli;
      if (!cli) return;
      const paths = opts.platform === 'win32' ? path.win32 : path.posix;
      const command = await findExecutable(cli.command, {
        pathEnv: opts.pathEnv,
        extraDirs: cli.homeDirs.map((d) => paths.join(opts.userHome, d)),
        platform: opts.platform,
        isExecutable: opts.isExecutable ?? isExecutableFile,
      });
      if (command && (await (opts.probe ?? probe)(command, cli.probeArgs))) found[b.id] = command;
    }),
  );
  return found;
}
