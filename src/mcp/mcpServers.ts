/**
 * MCP servers passed to agents on session setup (#66). Three sources, later ones winning on a name clash:
 * the workspace `.mcp.json` (skipped for harnesses that read it themselves), the `sunbeam.mcpServers` setting
 * (user and workspace scope; a workspace entry replaces the user entry of that name as a whole, see
 * `layerMcpServerSettings`), and a harness's own `sunbeam.harnesses[].mcpServers`. A `null`
 * entry removes a server of the same name from the earlier sources. Pure: no VS Code API, no file system.
 */
import type { McpServerSpec, McpSupport, McpTransport } from '../acp/types';
import { expandTemplate, type TemplateVars } from '../harness/resolve';

export type McpServerSource = 'mcp.json' | 'settings' | 'harness';

/** A parsed, not yet expanded server entry. */
export type McpServerEntry =
  | {
      transport: 'stdio';
      name: string;
      source: McpServerSource;
      command: string;
      args: string[];
      env: Record<string, string>;
    }
  | {
      transport: 'http' | 'sse';
      name: string;
      source: McpServerSource;
      url: string;
      headers: Record<string, string>;
    };

/** Name → entry, or `null` to remove a server of that name from an earlier source. */
export type McpServerMap = ReadonlyMap<string, McpServerEntry | null>;

/** A configured server that is not sent, and why (logged; shown once per harness and server). */
export interface SkippedMcpServer {
  name: string;
  reason: string;
}

/** Harnesses that load the workspace `.mcp.json` themselves; they don't get it again by default. */
const READS_MCP_JSON_NATIVELY = new Set(['claude-agent']);

/** Whether a harness gets the `.mcp.json` servers: its `readMcpJson` setting, else all but Claude Agent. */
export function passesMcpJson(harnessId: string, readMcpJson: boolean | undefined): boolean {
  return readMcpJson ?? !READS_MCP_JSON_NATIVELY.has(harnessId);
}

const TRANSPORTS: readonly string[] = ['stdio', 'http', 'sse'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** A `{NAME: value}` map of strings, or undefined (with a warning) when it is anything else. */
function stringMap(
  raw: unknown,
  at: string,
  warn: (m: string) => void,
): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return {};
  if (isRecord(raw) && Object.values(raw).every((v) => typeof v === 'string'))
    return raw as Record<string, string>;
  warn(`${at}: expected an object of strings; server ignored.`);
  return undefined;
}

/**
 * Parses one `mcpServers` object (`{name: {type?, command, args, env} | {type, url, headers} | null}`), the shape
 * of `.mcp.json`, `sunbeam.mcpServers` and `sunbeam.harnesses[].mcpServers`. `type` defaults to `stdio` with a
 * `command`, `http` with a `url`. Invalid entries are warned about and left out.
 */
/**
 * `sunbeam.mcpServers` from the user and workspace scopes, by name: a workspace entry replaces the user entry of the
 * same name as a whole. VS Code's own merge (`getConfiguration().get`) is deep, so a workspace entry would inherit the
 * user entry's `args`, `env` or `headers` it does not set, and launch with values nobody saw together (review
 * finding on #158). A workspace value that is not an object is passed on as is (the parser reports it).
 */
export function layerMcpServerSettings(user: unknown, workspace: unknown): unknown {
  if (workspace === undefined || workspace === null) return user;
  if (!isRecord(workspace) || !isRecord(user)) return workspace;
  return { ...user, ...workspace };
}

export function parseMcpServers(
  raw: unknown,
  at: string,
  source: McpServerSource,
  warn: (message: string) => void,
): Map<string, McpServerEntry | null> {
  const out = new Map<string, McpServerEntry | null>();
  if (raw === undefined || raw === null) return out;
  if (!isRecord(raw)) {
    warn(`${at}: expected an object of servers by name; ignored.`);
    return out;
  }
  for (const [rawName, value] of Object.entries(raw)) {
    const name = rawName.trim();
    const here = `${at}["${rawName}"]`;
    if (!name) {
      warn(`${here}: the server name is empty; ignored.`);
      continue;
    }
    if (value === null) {
      out.set(name, null);
      continue;
    }
    if (!isRecord(value)) {
      warn(`${here}: expected an object; ignored.`);
      continue;
    }
    const type =
      value['type'] ??
      (value['url'] !== undefined ? 'http' : value['command'] !== undefined ? 'stdio' : undefined);
    if (typeof type !== 'string' || !TRANSPORTS.includes(type)) {
      warn(
        type === undefined
          ? `${here}: needs a "command" (stdio) or a "url" (http, sse); ignored.`
          : `${here}: unknown type ${JSON.stringify(type)} (expected stdio, http or sse); ignored.`,
      );
      continue;
    }
    if (type === 'stdio') {
      const { command, args } = value;
      if (typeof command !== 'string' || !command.trim()) {
        warn(`${here}: "command" must be a non-empty string; ignored.`);
        continue;
      }
      if (
        args !== undefined &&
        !(Array.isArray(args) && args.every((a) => typeof a === 'string'))
      ) {
        warn(`${here}.args: expected an array of strings; ignored.`);
        continue;
      }
      const env = stringMap(value['env'], `${here}.env`, warn);
      if (!env) continue;
      out.set(name, {
        transport: 'stdio',
        name,
        source,
        command: command.trim(),
        args: args ?? [],
        env,
      });
    } else {
      const url = value['url'];
      if (typeof url !== 'string' || !url.trim()) {
        warn(`${here}: "url" must be a non-empty string; ignored.`);
        continue;
      }
      const headers = stringMap(value['headers'], `${here}.headers`, warn);
      if (!headers) continue;
      out.set(name, {
        transport: type as 'http' | 'sse',
        name,
        source,
        url: url.trim(),
        headers,
      });
    }
  }
  return out;
}

/** Layers the sources in order (later wins by name; `null` removes) and returns the servers left, by name. */
export function mergeMcpServers(...layers: McpServerMap[]): McpServerEntry[] {
  const merged = new Map<string, McpServerEntry>();
  for (const layer of layers) {
    for (const [name, entry] of layer) {
      merged.delete(name);
      if (entry) merged.set(name, entry);
    }
  }
  return [...merged.values()];
}

/**
 * Expands `.mcp.json` variables the way Claude Code does: `${VAR}` and `${VAR:-default}` from the environment.
 * An unset variable without a default expands to an empty string.
 */
export function expandMcpJsonVars(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_m, name: string, def?: string) => {
      const v = env[name];
      return v !== undefined && v !== '' ? v : (def ?? '');
    },
  );
}

function mapValues(
  record: Record<string, string>,
  f: (v: string) => string,
): Record<string, string> {
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, f(v)]));
}

/**
 * Expands variables in every string of an entry: Sunbeam templates (`${env:NAME}`, `${userHome}`,
 * `${workspaceFolder}`, `${cwd}`) for settings, Claude Code's `${VAR}` / `${VAR:-default}` for `.mcp.json`.
 */
export function expandMcpServer(entry: McpServerEntry, vars: TemplateVars): McpServerEntry {
  const x =
    entry.source === 'mcp.json'
      ? (v: string) => expandMcpJsonVars(v, vars.env)
      : (v: string) => expandTemplate(v, vars);
  return entry.transport === 'stdio'
    ? {
        ...entry,
        command: x(entry.command),
        args: entry.args.map(x),
        env: mapValues(entry.env, x),
      }
    : { ...entry, url: x(entry.url), headers: mapValues(entry.headers, x) };
}

/** The version-neutral spec sent to the protocol driver (drops `source`). */
export function toSpec(entry: McpServerEntry): McpServerSpec {
  return entry.transport === 'stdio'
    ? {
        transport: 'stdio',
        name: entry.name,
        command: entry.command,
        args: entry.args,
        env: entry.env,
      }
    : { transport: entry.transport, name: entry.name, url: entry.url, headers: entry.headers };
}

const TRANSPORT_LABEL: Record<McpTransport, string> = {
  stdio: 'stdio',
  http: 'HTTP',
  sse: 'SSE',
  acp: 'MCP over ACP',
};

/** Splits servers into those the agent accepts and those it doesn't advertise a transport for. */
export function filterBySupport(
  servers: readonly McpServerSpec[],
  support: McpSupport,
): { sent: McpServerSpec[]; skipped: SkippedMcpServer[] } {
  const sent: McpServerSpec[] = [];
  const skipped: SkippedMcpServer[] = [];
  for (const s of servers) {
    if (support[s.transport]) sent.push(s);
    else
      skipped.push({
        name: s.name,
        reason: `the agent does not support ${TRANSPORT_LABEL[s.transport]} MCP servers`,
      });
  }
  return { sent, skipped };
}
