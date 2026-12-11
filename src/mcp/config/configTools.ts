/**
 * The `configuration` tools of the built-in Sunbeam MCP server (#158): MCP servers (`sunbeam.mcpServers`), harnesses
 * and start presets (`sunbeam.harnesses`). Rules (decisions on #158):
 * - Reads run directly; they show env and header names, never their values.
 * - Every write and removal asks the user first, showing the exact command line, URL and env/header names. Declining
 *   changes nothing and answers cancelled.
 * - Secret-looking values must be `${env:NAME}` templates (`configSecrets`); literal ones are refused.
 * - MCP servers go to user settings, or the workspace's on request; harnesses and presets only to user settings,
 *   because VS Code does not merge the `sunbeam.harnesses` list across scopes.
 */
import { type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { redactSecrets } from '../../acp/redact';
import { parseStartPresets } from '../../harness/startOptions';
import { parseMcpServers, type McpServerEntry } from '../mcpServers';
import { json, toolError } from '../toolResults';
import { argsProblems, jsonProblems, mapProblems, textProblems } from './configSecrets';
import { type ConfigControlPort, type SettingsScope } from './configControl';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const REMOVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

/** The built-in server's own name: a configured server with it is never sent (#66). */
const RESERVED_SERVER = 'sunbeam';
/** Ids agents may give new harnesses and presets. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

type Raw = Record<string, unknown>;

function isRecord(v: unknown): v is Raw {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const ok = (message: string) => json({ ok: true, message });
const cancelled = () =>
  json({ ok: false, cancelled: true, message: 'The user declined. Nothing changed.' });

const scopeLabel = (scope: SettingsScope) =>
  scope === 'user' ? 'User settings' : 'Workspace settings';

/** A command line as the user would type it. */
function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args]
    .map((a) => (/[\s"'\\]/.test(a) || !a ? JSON.stringify(a) : a))
    .join(' ');
}

/** Env or header names; `${env:…}` references are shown (they hold no secret), other values are not. */
function describeNames(map: Readonly<Record<string, string>>): string {
  const names = Object.entries(map).map(([k, v]) =>
    /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/.test(v) ? `${k} = ${v}` : k,
  );
  return names.length ? names.join(', ') : 'none';
}

/** The confirmation lines for an MCP server entry. */
function describeServer(e: McpServerEntry): string[] {
  return e.transport === 'stdio'
    ? [
        'Type: stdio (Sunbeam starts this command for every session)',
        `Command: ${commandLine(e.command, e.args)}`,
        `Environment variables: ${describeNames(e.env)}`,
      ]
    : [`Type: ${e.transport}`, `URL: ${e.url}`, `Headers: ${describeNames(e.headers)}`];
}

/** What `list_mcp_servers` shows for an entry: names only for env and headers, secret text redacted. */
function serverSummary(e: McpServerEntry) {
  return e.transport === 'stdio'
    ? {
        name: e.name,
        type: e.transport,
        command: redactSecrets(e.command),
        args: e.args.map(redactSecrets),
        envNames: Object.keys(e.env),
      }
    : {
        name: e.name,
        type: e.transport,
        url: redactSecrets(e.url),
        headerNames: Object.keys(e.headers),
      };
}

/** Parses one raw server; the warnings say what is wrong with it. */
function parseServer(name: string, raw: unknown): { entry?: McpServerEntry; problems: string[] } {
  const problems: string[] = [];
  const parsed = parseMcpServers({ [name]: raw }, 'server', 'settings', (m) => problems.push(m));
  const entry = parsed.get(name.trim());
  return entry ? { entry, problems } : { problems: problems.length ? problems : ['invalid'] };
}

const stringMap = z.record(z.string(), z.string());

/** Registers the configuration tools on `server`. */
export function registerConfigTools(server: McpServer, port: ConfigControlPort): void {
  /** `sunbeam.mcpServers` in `scope` as an object, or an error message when it is something else. */
  const serversIn = (scope: SettingsScope): Raw | string => {
    const raw = port.mcpServers(scope);
    if (raw === undefined || raw === null) return {};
    return isRecord(raw)
      ? raw
      : `sunbeam.mcpServers in ${scopeLabel(scope)} is not an object; fix it in the settings first.`;
  };
  /** The user's `sunbeam.harnesses` list, or an error message when it is something else. */
  const userHarnesses = (): unknown[] | string => {
    const raw = port.harnessSettings('user');
    if (raw === undefined || raw === null) return [];
    return Array.isArray(raw)
      ? [...(raw as unknown[])]
      : 'sunbeam.harnesses in User settings is not a list; fix it in the settings first.';
  };
  const entryIndex = (list: readonly unknown[], id: string) =>
    list.findIndex((e) => isRecord(e) && typeof e['id'] === 'string' && e['id'].trim() === id);
  /** Added to confirmations: a workspace harness list hides the user's in this workspace. */
  const shadowNote = (): string[] =>
    Array.isArray(port.harnessSettings('workspace'))
      ? [
          '',
          'Note: this workspace sets its own sunbeam.harnesses list, which replaces the user list here. The ' +
            'change applies in other workspaces, not in this one.',
        ]
      : [];
  const refuse = (problems: string[]) =>
    toolError(`Not changed:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  // ---------------- MCP servers ----------------

  server.registerTool(
    'list_mcp_servers',
    {
      title: 'List MCP servers',
      description:
        'The MCP servers Sunbeam passes to sessions: `sunbeam.mcpServers` in user and workspace settings, and ' +
        "each harness's own `mcpServers`. Env and header values are not shown, only their names. Servers in a " +
        "session folder's `.mcp.json` are not listed (edit that file instead).",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => {
      const scoped = (['user', 'workspace'] as const).map((scope) => {
        const problems: string[] = [];
        const raw = serversIn(scope);
        const parsed =
          typeof raw === 'string'
            ? new Map<string, McpServerEntry | null>()
            : parseMcpServers(raw, 'sunbeam.mcpServers', 'settings', (m) => problems.push(m));
        return {
          scope,
          servers: [...parsed.values()].flatMap((e) => (e ? [serverSummary(e)] : [])),
          removed: [...parsed].flatMap(([name, e]) => (e === null ? [name] : [])),
          ...(typeof raw === 'string' ? { error: raw } : {}),
          ...(problems.length ? { invalid: problems } : {}),
        };
      });
      const harnessServers = (['user', 'workspace'] as const).flatMap((scope) => {
        const list = port.harnessSettings(scope);
        if (!Array.isArray(list)) return [];
        return (list as unknown[]).flatMap((h) => {
          if (!isRecord(h) || typeof h['id'] !== 'string' || !isRecord(h['mcpServers'])) return [];
          const parsed = parseMcpServers(h['mcpServers'], 'mcpServers', 'harness', () => undefined);
          return [
            {
              scope,
              harnessId: h['id'],
              servers: [...parsed.values()].flatMap((e) => (e ? [serverSummary(e)] : [])),
            },
          ];
        });
      });
      return json({ settings: scoped, harnesses: harnessServers });
    },
  );

  server.registerTool(
    'set_mcp_server',
    {
      title: 'Add or change an MCP server',
      description:
        'Adds an MCP server to `sunbeam.mcpServers`, or changes one, after the user confirms (the dialog shows ' +
        'the command line or URL and the env/header names). stdio servers need a `command`; http and sse ' +
        'servers a `url`. When changing a server of the same type, fields you leave out keep their value. ' +
        'Secrets are never written: secret-looking env, header or argument values must be `${env:NAME}` ' +
        'templates. Sessions get the server when they start, load or resume.',
      inputSchema: z.object({
        name: z.string(),
        type: z
          .enum(['stdio', 'http', 'sse'])
          .optional()
          .describe('Default: stdio with a command, http with a url.'),
        command: z.string().optional(),
        args: z.array(z.string()).optional(),
        env: stringMap.optional().describe('Replaces all current env entries.'),
        url: z.string().optional(),
        headers: stringMap.optional().describe('Replaces all current headers.'),
        scope: z
          .enum(['user', 'workspace'])
          .optional()
          .describe("'user' (default) or 'workspace' (this workspace's settings)."),
      }),
      annotations: WRITE,
    },
    async ({ name: rawName, type, command, args, env, url, headers, scope: rawScope }) => {
      const name = rawName.trim();
      const scope = rawScope ?? 'user';
      if (!name) return toolError('The server needs a name.');
      if (name.toLowerCase() === RESERVED_SERVER)
        return toolError(`"${RESERVED_SERVER}" is Sunbeam's own server; choose another name.`);
      if (scope === 'workspace' && !port.canWriteWorkspace())
        return toolError('No workspace folder is open, so workspace settings cannot be written.');
      const current = serversIn(scope);
      if (typeof current === 'string') return toolError(current);
      const before = isRecord(current[name]) ? current[name] : undefined;
      const beforeEntry = before ? parseServer(name, before).entry : undefined;
      const transport =
        type ??
        (url !== undefined ? 'http' : command !== undefined ? 'stdio' : beforeEntry?.transport) ??
        'stdio';
      // Fields left out keep their value only when the type stays the same.
      const keep = beforeEntry?.transport === transport ? beforeEntry : undefined;
      const raw: Raw =
        transport === 'stdio'
          ? {
              command: command ?? (keep?.transport === 'stdio' ? keep.command : undefined),
              ...((args ?? (keep?.transport === 'stdio' ? keep.args : [])).length
                ? { args: args ?? (keep?.transport === 'stdio' ? keep.args : []) }
                : {}),
              ...(Object.keys(env ?? (keep?.transport === 'stdio' ? keep.env : {})).length
                ? { env: env ?? (keep?.transport === 'stdio' ? keep.env : {}) }
                : {}),
            }
          : {
              type: transport,
              url: url ?? (keep && keep.transport !== 'stdio' ? keep.url : undefined),
              ...(Object.keys(headers ?? (keep && keep.transport !== 'stdio' ? keep.headers : {}))
                .length
                ? { headers: headers ?? (keep && keep.transport !== 'stdio' ? keep.headers : {}) }
                : {}),
            };
      const { entry, problems } = parseServer(name, raw);
      if (!entry) return refuse(problems);
      const secrets =
        entry.transport === 'stdio'
          ? [
              ...argsProblems('command line', [entry.command, ...entry.args]),
              ...mapProblems('env', entry.env),
            ]
          : [...textProblems('url', entry.url), ...mapProblems('headers', entry.headers)];
      if (secrets.length) return refuse(secrets);
      if (before && JSON.stringify(before) === JSON.stringify(raw))
        return ok(`"${name}" in ${scopeLabel(scope)} already has these values. Nothing changed.`);
      const detail = [
        ...describeServer(entry),
        ...(beforeEntry ? ['', 'Currently:', ...describeServer(beforeEntry)] : []),
      ].join('\n');
      const verb = before ? 'change' : 'add';
      if (
        !(await port.confirm(
          `An agent wants to ${verb} the MCP server "${name}" in ${scopeLabel(scope)}.`,
          detail,
          before ? 'Change MCP Server' : 'Add MCP Server',
        ))
      )
        return cancelled();
      await port.writeMcpServers(scope, { ...current, [name]: raw });
      return ok(
        `"${name}" saved in ${scopeLabel(scope)}. Sessions get it when they start, load or resume.`,
      );
    },
  );

  server.registerTool(
    'remove_mcp_server',
    {
      title: 'Remove an MCP server',
      description:
        'Removes an MCP server from `sunbeam.mcpServers` in user (default) or workspace settings, after the user ' +
        'confirms.',
      inputSchema: z.object({
        name: z.string(),
        scope: z.enum(['user', 'workspace']).optional(),
      }),
      annotations: REMOVE,
    },
    async ({ name: rawName, scope: rawScope }) => {
      const name = rawName.trim();
      const scope = rawScope ?? 'user';
      const current = serversIn(scope);
      if (typeof current === 'string') return toolError(current);
      if (!isRecord(current[name])) {
        const other: SettingsScope = scope === 'user' ? 'workspace' : 'user';
        const elsewhere = serversIn(other);
        return toolError(
          typeof elsewhere !== 'string' && isRecord(elsewhere[name])
            ? `"${name}" is not in ${scopeLabel(scope)}; it is in ${scopeLabel(other)} (scope "${other}").`
            : `No MCP server "${name}" in ${scopeLabel(scope)}. Harness servers and .mcp.json files are not ` +
                'changed by this tool.',
        );
      }
      const { entry } = parseServer(name, current[name]);
      if (
        !(await port.confirm(
          `An agent wants to remove the MCP server "${name}" from ${scopeLabel(scope)}.`,
          entry ? describeServer(entry).join('\n') : 'The entry is invalid.',
          'Remove MCP Server',
        ))
      )
        return cancelled();
      const rest = Object.fromEntries(Object.entries(current).filter(([k]) => k !== name));
      await port.writeMcpServers(scope, Object.keys(rest).length ? rest : undefined);
      return ok(`"${name}" removed from ${scopeLabel(scope)}.`);
    },
  );

  // ---------------- Harnesses ----------------

  server.registerTool(
    'list_harnesses',
    {
      title: 'List harnesses',
      description:
        'The agent harnesses Sunbeam can start (built-in and custom), how each launches (env names only), its ' +
        'start presets, and which ones have an entry in user settings.',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => {
      const list = userHarnesses();
      const user = typeof list === 'string' ? [] : list;
      const harnesses = port.harnesses().map((h) => {
        const entry = user[entryIndex(user, h.id)];
        const userPresets = new Set(
          isRecord(entry) && Array.isArray(entry['presets'])
            ? (entry['presets'] as unknown[]).flatMap((p) =>
                isRecord(p) && typeof p['id'] === 'string' ? [p['id']] : [],
              )
            : [],
        );
        return {
          id: h.id,
          name: h.name,
          builtin: h.builtin,
          ...(h.command
            ? { command: redactSecrets(h.command), args: h.args.map(redactSecrets) }
            : {}),
          ...(h.envNames.length ? { envNames: h.envNames } : {}),
          ...(h.launchError ? { launchError: h.launchError } : {}),
          inUserSettings: isRecord(entry),
          presets: h.presets.map((p) => ({ ...p, inUserSettings: userPresets.has(p.id) })),
        };
      });
      return json({ harnesses, ...(typeof list === 'string' ? { error: list } : {}) });
    },
  );

  server.registerTool(
    'set_harness',
    {
      title: 'Add or change a harness',
      description:
        "Adds a custom command harness, or changes a harness's display name, command, args or env, in user " +
        'settings, after the user confirms (the dialog shows the command line and env names). For a built-in ' +
        'harness a command replaces its usual launch. Fields you leave out keep their value. Secret-looking ' +
        'values must be `${env:NAME}` templates.',
      inputSchema: z.object({
        id: z.string(),
        displayName: z.string().optional(),
        command: z
          .string()
          .optional()
          .describe('Required for a new harness. It must speak ACP over stdio.'),
        args: z.array(z.string()).optional(),
        env: stringMap.optional().describe('Replaces all current env entries.'),
      }),
      annotations: WRITE,
    },
    async ({ id: rawId, displayName, command, args, env }) => {
      const id = rawId.trim();
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const index = entryIndex(list, id);
      const view = port.harnesses().find((h) => h.id === id);
      if (index < 0 && view && !view.builtin)
        return toolError(
          `"${id}" is defined in workspace settings; agents only change user settings. Edit it there.`,
        );
      if (index < 0 && !view) {
        if (!ID.test(id))
          return toolError('A new harness id uses letters, digits, ".", "_" or "-" (at most 64).');
        if (!command?.trim()) return toolError('A new harness needs a command.');
      }
      if (command !== undefined && !command.trim())
        return toolError('The command cannot be empty.');
      if (
        displayName === undefined &&
        command === undefined &&
        args === undefined &&
        env === undefined
      )
        return toolError('Nothing to change: give a displayName, command, args or env.');
      const before = isRecord(list[index]) ? list[index] : undefined;
      const entry: Raw = {
        ...(before ?? { id }),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(command !== undefined ? { command: command.trim() } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(env !== undefined ? { env } : {}),
      };
      const entryCommand = typeof entry['command'] === 'string' ? entry['command'] : undefined;
      const entryArgs = Array.isArray(entry['args']) ? (entry['args'] as string[]) : [];
      const entryEnv = isRecord(entry['env']) ? (entry['env'] as Record<string, string>) : {};
      const secrets = [
        ...(entryCommand ? argsProblems('command line', [entryCommand, ...entryArgs]) : []),
        ...mapProblems('env', entryEnv),
      ];
      if (secrets.length) return refuse(secrets);
      if (before && JSON.stringify(before) === JSON.stringify(entry))
        return ok(`"${id}" already has these values. Nothing changed.`);
      const name =
        (typeof entry['displayName'] === 'string' && entry['displayName']) || view?.name || id;
      const detail = [
        ...(view?.builtin ? [`Built-in harness: ${view.name}`] : []),
        `Display name: ${name}`,
        entryCommand
          ? `Command: ${commandLine(entryCommand, entryArgs)}${view?.builtin ? ' (replaces its usual launch)' : ''}`
          : 'Command: the built-in launch',
        `Environment variables: ${describeNames(entryEnv)}`,
        ...shadowNote(),
      ].join('\n');
      const adding = !view;
      if (
        !(await port.confirm(
          adding
            ? `An agent wants to add the custom harness "${name}" to User settings.`
            : `An agent wants to change the harness "${name}" in User settings.`,
          detail,
          adding ? 'Add Harness' : 'Change Harness',
        ))
      )
        return cancelled();
      if (index >= 0) list[index] = entry;
      else list.push(entry);
      await port.writeUserHarnesses(list);
      return ok(`"${name}" saved in User settings. New sessions use it.`);
    },
  );

  server.registerTool(
    'remove_harness',
    {
      title: 'Remove a harness',
      description:
        "Removes a harness's entry from user settings, after the user confirms: a custom harness disappears; a " +
        'built-in one goes back to its defaults (its command override, env, presets and MCP servers there go too).',
      inputSchema: z.object({ id: z.string() }),
      annotations: REMOVE,
    },
    async ({ id: rawId }) => {
      const id = rawId.trim();
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const index = entryIndex(list, id);
      if (index < 0) return toolError(`"${id}" has no entry in User settings.`);
      const view = port.harnesses().find((h) => h.id === id);
      const name = view?.name ?? id;
      const entry = list[index] as Raw;
      const parts = [
        'command',
        'args',
        'env',
        'presets',
        'startOptions',
        'mcpServers',
        'agentInstructions',
      ];
      const has = parts.filter((p) => entry[p] !== undefined);
      if (
        !(await port.confirm(
          view?.builtin
            ? `An agent wants to reset the built-in harness "${name}" to its defaults.`
            : `An agent wants to remove the custom harness "${name}".`,
          [
            `Removes its entry from User settings${has.length ? ` (${has.join(', ')})` : ''}.`,
            ...shadowNote(),
          ].join('\n'),
          view?.builtin ? 'Reset Harness' : 'Remove Harness',
        ))
      )
        return cancelled();
      list.splice(index, 1);
      await port.writeUserHarnesses(list.length ? list : undefined);
      return ok(view?.builtin ? `"${name}" is back to its defaults.` : `"${name}" was removed.`);
    },
  );

  // ---------------- Start presets ----------------

  server.registerTool(
    'set_start_preset',
    {
      title: 'Add or change a start preset',
      description:
        "Adds or changes a harness's start preset (offered in New Session) in user settings, after the user " +
        'confirms. A preset sets config options (configId → value, e.g. mode or model), `_meta` for the setup ' +
        'requests, and startup commands sent before the first prompt. A preset with the id of a built-in one ' +
        'replaces it. Fields you leave out keep their value.',
      inputSchema: z.object({
        harnessId: z.string(),
        id: z.string(),
        label: z.string().optional(),
        description: z.string().optional(),
        configOptions: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
        meta: z.record(z.string(), z.unknown()).optional(),
        startupCommands: z
          .array(
            z.union([
              z.string(),
              z.object({ text: z.string(), rerunOnReconnect: z.boolean().optional() }),
            ]),
          )
          .optional(),
      }),
      annotations: WRITE,
    },
    async (input) => {
      const harnessId = input.harnessId.trim();
      const id = input.id.trim();
      const view = port.harnesses().find((h) => h.id === harnessId);
      if (!view) return toolError(`No harness "${harnessId}". Use list_harnesses.`);
      if (!ID.test(id))
        return toolError('A preset id uses letters, digits, ".", "_" or "-" (at most 64).');
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const index = entryIndex(list, harnessId);
      if (index < 0 && !view.builtin)
        return toolError(
          `"${harnessId}" is defined in workspace settings; agents only change user settings. Edit it there.`,
        );
      const entry: Raw = isRecord(list[index]) ? { ...list[index] } : { id: harnessId };
      if (entry['presets'] !== undefined && !Array.isArray(entry['presets']))
        return toolError(
          `The presets of "${harnessId}" in User settings are not a list; fix them first.`,
        );
      const presets = [...((entry['presets'] as unknown[] | undefined) ?? [])];
      const at = presets.findIndex((p) => isRecord(p) && p['id'] === id);
      const before = at >= 0 && isRecord(presets[at]) ? presets[at] : undefined;
      const builtinPreset = !before && view.presets.some((p) => p.id === id);
      const raw: Raw = { ...(before ?? {}), id };
      for (const key of [
        'label',
        'description',
        'configOptions',
        'meta',
        'startupCommands',
      ] as const)
        if (input[key] !== undefined) raw[key] = input[key];
      raw['label'] ??= id;
      const problems: string[] = [];
      const [preset] = parseStartPresets([raw], 'preset', (m) => problems.push(m));
      if (!preset || problems.length)
        return refuse(problems.length ? problems : ['invalid preset']);
      const secrets = [
        ...jsonProblems('configOptions', raw['configOptions']),
        ...jsonProblems('meta', raw['meta']),
        ...preset.startupCommands.flatMap((c, i) => textProblems(`startupCommands[${i}]`, c.text)),
      ];
      if (secrets.length) return refuse(secrets);
      if (before && JSON.stringify(before) === JSON.stringify(raw))
        return ok(`The preset "${id}" already has these values. Nothing changed.`);
      const detail = [
        `Harness: ${view.name}`,
        `Label: ${preset.label}`,
        ...(preset.description ? [`Description: ${preset.description}`] : []),
        `Config options: ${preset.configOptions.map((o) => `${o.configId} = ${String(o.value)}`).join(', ') || 'none'}`,
        `Startup commands: ${preset.startupCommands.map((c) => c.text).join(' | ') || 'none'}`,
        `_meta: ${preset.meta ? Object.keys(preset.meta).join(', ') : 'none'}`,
        ...(builtinPreset ? ['', 'Replaces the built-in preset with this id.'] : []),
        ...shadowNote(),
      ].join('\n');
      if (
        !(await port.confirm(
          `An agent wants to ${before ? 'change' : 'add'} the start preset "${preset.label}" for ${view.name}.`,
          detail,
          before ? 'Change Preset' : 'Add Preset',
        ))
      )
        return cancelled();
      if (at >= 0) presets[at] = raw;
      else presets.push(raw);
      entry['presets'] = presets;
      if (index >= 0) list[index] = entry;
      else list.push(entry);
      await port.writeUserHarnesses(list);
      return ok(`The preset "${preset.label}" is saved for ${view.name} in User settings.`);
    },
  );

  server.registerTool(
    'remove_start_preset',
    {
      title: 'Remove a start preset',
      description:
        "Removes a start preset from a harness's entry in user settings, after the user confirms. Built-in " +
        'presets cannot be removed (one in the settings with the same id replaces it).',
      inputSchema: z.object({ harnessId: z.string(), presetId: z.string() }),
      annotations: REMOVE,
    },
    async ({ harnessId: rawHarness, presetId: rawPreset }) => {
      const harnessId = rawHarness.trim();
      const presetId = rawPreset.trim();
      const list = userHarnesses();
      if (typeof list === 'string') return toolError(list);
      const index = entryIndex(list, harnessId);
      const entry = isRecord(list[index]) ? { ...list[index] } : undefined;
      const presets =
        entry && Array.isArray(entry['presets']) ? [...(entry['presets'] as unknown[])] : [];
      const at = presets.findIndex((p) => isRecord(p) && p['id'] === presetId);
      const view = port.harnesses().find((h) => h.id === harnessId);
      if (!entry || at < 0)
        return toolError(
          view?.presets.some((p) => p.id === presetId)
            ? `"${presetId}" is a built-in preset of ${view.name}; built-in presets cannot be removed.`
            : `No preset "${presetId}" for "${harnessId}" in User settings.`,
        );
      const label =
        isRecord(presets[at]) && typeof presets[at]['label'] === 'string'
          ? presets[at]['label']
          : presetId;
      if (
        !(await port.confirm(
          `An agent wants to remove the start preset "${label}" from ${view?.name ?? harnessId}.`,
          ['From User settings.', ...shadowNote()].join('\n'),
          'Remove Preset',
        ))
      )
        return cancelled();
      presets.splice(at, 1);
      if (presets.length) entry['presets'] = presets;
      else delete entry['presets'];
      list[index] = entry;
      await port.writeUserHarnesses(list);
      return ok(`The preset "${label}" was removed.`);
    },
  );
}
