/**
 * Resolves the MCP servers a session of a harness gets (#66): reads the sources, merges, expands variables and
 * makes stdio commands absolute (ACP requires an absolute `command`). File and PATH access are injected, so
 * this runs in unit tests without VS Code.
 */
import path from 'node:path';
import type { McpServerSpec } from '../acp/types';
import type { TemplateVars } from '../harness/resolve';
import { findExecutable } from '../harness/localCli';
import {
  expandMcpServer,
  mergeMcpServers,
  parseMcpServers,
  passesMcpJson,
  toSpec,
  type McpServerEntry,
  type McpServerMap,
  type SkippedMcpServer,
} from './mcpServers';

const MCP_JSON = '.mcp.json';

export interface ResolveMcpInput {
  harnessId: string;
  /** Raw `sunbeam.harnesses[].mcpServers`. */
  harnessServers: unknown;
  /** `sunbeam.harnesses[].readMcpJson`. */
  readMcpJson: boolean | undefined;
  /** Raw `sunbeam.mcpServers` (user and workspace scope already merged by VS Code). */
  globalServers: unknown;
  /** The session's working directory: where `.mcp.json` is read and relative commands resolve. */
  cwd: string;
  /** Template variables; `env` is also searched for `PATH`. */
  vars: TemplateVars;
  platform: NodeJS.Platform;
}

export interface ResolveMcpDeps {
  /** The file's text, or undefined when it does not exist. */
  readFile: (file: string) => Promise<string | undefined>;
  isExecutable: (file: string) => Promise<boolean>;
  /** Configuration problems (invalid entries, unreadable `.mcp.json`). */
  warn: (message: string) => void;
}

export interface ResolvedMcpServers {
  servers: McpServerSpec[];
  skipped: SkippedMcpServer[];
}

async function readMcpJsonServers(
  cwd: string,
  deps: ResolveMcpDeps,
  platform: NodeJS.Platform,
): Promise<McpServerMap> {
  const file = (platform === 'win32' ? path.win32 : path.posix).join(cwd, MCP_JSON);
  let text: string | undefined;
  try {
    text = await deps.readFile(file);
  } catch (err) {
    deps.warn(`${file}: could not be read (${err instanceof Error ? err.message : String(err)}).`);
    return new Map();
  }
  if (text === undefined) return new Map();
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    deps.warn(`${file}: not valid JSON; ignored.`);
    return new Map();
  }
  const servers = (doc as { mcpServers?: unknown } | null)?.mcpServers;
  return parseMcpServers(servers, `${file} mcpServers`, 'mcp.json', deps.warn);
}

/**
 * An absolute stdio command: absolute as given, relative to `cwd` when it contains a path separator, else the
 * first match on `PATH` (Windows: `.exe`, `.cmd`, `.bat`). Undefined when a bare name is not on `PATH`.
 */
async function absoluteCommand(
  command: string,
  input: ResolveMcpInput,
  deps: ResolveMcpDeps,
): Promise<string | undefined> {
  const win = input.platform === 'win32';
  const paths = win ? path.win32 : path.posix;
  if (paths.isAbsolute(command)) return command;
  if (command.includes('/') || (win && command.includes('\\')))
    return paths.resolve(input.cwd, command);
  return findExecutable(command, {
    pathEnv: input.vars.env['PATH'] ?? (win ? input.vars.env['Path'] : undefined),
    extraDirs: [],
    platform: input.platform,
    isExecutable: deps.isExecutable,
    windowsExtensions: paths.extname(command) ? [''] : ['.exe', '.cmd', '.bat'],
  });
}

export async function resolveMcpServers(
  input: ResolveMcpInput,
  deps: ResolveMcpDeps,
): Promise<ResolvedMcpServers> {
  const layers: McpServerMap[] = [];
  if (passesMcpJson(input.harnessId, input.readMcpJson))
    layers.push(await readMcpJsonServers(input.cwd, deps, input.platform));
  layers.push(parseMcpServers(input.globalServers, 'sunbeam.mcpServers', 'settings', deps.warn));
  layers.push(
    parseMcpServers(
      input.harnessServers,
      `sunbeam.harnesses["${input.harnessId}"].mcpServers`,
      'harness',
      deps.warn,
    ),
  );

  const servers: McpServerSpec[] = [];
  const skipped: SkippedMcpServer[] = [];
  for (const raw of mergeMcpServers(...layers)) {
    const entry: McpServerEntry = expandMcpServer(raw, input.vars);
    if (entry.transport === 'stdio') {
      const command = await absoluteCommand(entry.command, input, deps);
      if (!command) {
        skipped.push({ name: entry.name, reason: `command "${entry.command}" not found on PATH` });
        continue;
      }
      servers.push(toSpec({ ...entry, command }));
    } else {
      servers.push(toSpec(entry));
    }
  }
  return { servers, skipped };
}
