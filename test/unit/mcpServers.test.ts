import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpConnection } from '../../src/acp/AcpConnection';
import { TrafficLog } from '../../src/acp/TrafficLog';
import { toV1McpServers } from '../../src/acp/protocol/v1';
import { toV2McpServers } from '../../src/acp/protocol/v2';
import { REDACTED } from '../../src/acp/redact';
import { type McpServerSpec } from '../../src/acp/types';
import { buildHarnessDefinitions } from '../../src/harness/resolve';
import {
  expandMcpJsonVars,
  filterBySupport,
  mergeMcpServers,
  parseMcpServers,
  passesMcpJson,
  type SkippedMcpServer,
} from '../../src/mcp/mcpServers';
import {
  resolveMcpServers,
  type ResolveMcpDeps,
  type ResolveMcpInput,
} from '../../src/mcp/resolveMcpServers';
import { RecordPersistence, TranscriptCache } from '../../src/model/persistence';
import { SessionService } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { TrackingBroker } from '../../src/model/TrackingBroker';
import { MemoryLogger, MemorySink, NodeFileAccess, ScriptedBroker } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';

const STDIO: McpServerSpec = {
  transport: 'stdio',
  name: 'fs',
  command: '/usr/bin/mcp-fs',
  args: ['--root', '/w'],
  env: { TOKEN: 'secret-1' },
};
const HTTP: McpServerSpec = {
  transport: 'http',
  name: 'gh',
  url: 'https://example.test/mcp',
  headers: { Authorization: 'Bearer secret-2' },
};
const SSE: McpServerSpec = {
  transport: 'sse',
  name: 'old',
  url: 'https://example.test/sse',
  headers: {},
};

suite('MCP servers (#66): parsing and merging', () => {
  test('type defaults from command/url; invalid entries are warned about and left out', () => {
    const warnings: string[] = [];
    const parsed = parseMcpServers(
      {
        a: { command: 'npx', args: ['x'] },
        b: { url: 'https://h/mcp', headers: { H: 'v' } },
        c: { type: 'sse', url: 'https://h/sse' },
        off: null,
        bad1: { type: 'ws', url: 'x' },
        bad2: { args: ['x'] },
        bad3: { command: 'x', env: { N: 1 } },
        bad4: 'nope',
        ' ': { command: 'x' },
      },
      'sunbeam.mcpServers',
      'settings',
      (m) => warnings.push(m),
    );
    assert.deepEqual([...parsed.keys()], ['a', 'b', 'c', 'off']);
    assert.deepEqual(parsed.get('a'), {
      transport: 'stdio',
      name: 'a',
      source: 'settings',
      command: 'npx',
      args: ['x'],
      env: {},
    });
    assert.equal(parsed.get('b')?.transport, 'http');
    assert.equal(parsed.get('c')?.transport, 'sse');
    assert.equal(parsed.get('off'), null);
    assert.equal(warnings.length, 5);
    assert.match(warnings.join('\n'), /\["bad1"\]: unknown type "ws"/);
    assert.match(warnings.join('\n'), /\["bad3"\]\.env: expected an object of strings/);
  });

  test('later sources win by name; null removes', () => {
    const warn = () => undefined;
    const json = parseMcpServers(
      { a: { command: 'j' }, b: { command: 'j' } },
      'x',
      'mcp.json',
      warn,
    );
    const global = parseMcpServers(
      { b: { command: 'g' }, c: { command: 'g' } },
      'x',
      'settings',
      warn,
    );
    const harness = parseMcpServers({ c: null, d: { url: 'https://d' } }, 'x', 'harness', warn);
    const merged = mergeMcpServers(json, global, harness);
    assert.deepEqual(
      merged.map((e) => [e.name, e.source]),
      [
        ['a', 'mcp.json'],
        ['b', 'settings'],
        ['d', 'harness'],
      ],
    );
  });

  test('.mcp.json variables: ${VAR} and ${VAR:-default}', () => {
    const env = { A: 'x', EMPTY: '' };
    assert.equal(expandMcpJsonVars('${A}/${B:-def}/${EMPTY:-e}/${C}', env), 'x/def/e/');
    assert.equal(expandMcpJsonVars('${env:A}', env), '${env:A}', 'Sunbeam syntax untouched');
  });

  test('.mcp.json goes to every harness but Claude Agent unless readMcpJson says otherwise', () => {
    assert.equal(passesMcpJson('codex', undefined), true);
    assert.equal(passesMcpJson('claude-agent', undefined), false);
    assert.equal(passesMcpJson('claude-agent', true), true);
    assert.equal(passesMcpJson('codex', false), false);
  });

  test('harnesses[].mcpServers kept raw, readMcpJson a boolean or warned', () => {
    const warnings: string[] = [];
    const defs = buildHarnessDefinitions(
      undefined,
      [
        { id: 'codex', mcpServers: { a: { command: 'x' } }, readMcpJson: false },
        { id: 'antigravity', readMcpJson: 'yes' },
        { id: 'mine', command: 'm', mcpServers: { b: null } },
      ],
      'darwin-aarch64',
      (m) => warnings.push(m),
    );
    const byId = new Map(defs.map((d) => [d.id, d]));
    assert.deepEqual(byId.get('codex')?.mcpServers, { a: { command: 'x' } });
    assert.equal(byId.get('codex')?.readMcpJson, false);
    assert.equal(byId.get('antigravity')?.readMcpJson, undefined);
    assert.deepEqual(byId.get('mine')?.mcpServers, { b: null });
    assert.deepEqual(warnings, [
      'sunbeam.harnesses["antigravity"].readMcpJson: expected true or false; ignored.',
    ]);
  });
});

suite('MCP servers (#66): resolution', () => {
  function input(over: Partial<ResolveMcpInput> = {}): ResolveMcpInput {
    return {
      harnessId: 'codex',
      harnessServers: undefined,
      readMcpJson: undefined,
      globalServers: undefined,
      cwd: '/w',
      vars: {
        userHome: '/home/u',
        workspaceFolder: '/w',
        cwd: '/w',
        env: { PATH: '/bin:/usr/bin', TOKEN: 't' },
      },
      platform: 'linux',
      ...over,
    };
  }
  function deps(files: Record<string, string>, executables: string[] = []) {
    const warnings: string[] = [];
    const d: ResolveMcpDeps = {
      readFile: (f) => Promise.resolve(files[f]),
      isExecutable: (f) => Promise.resolve(executables.includes(f)),
      warn: (m) => warnings.push(m),
    };
    return { d, warnings };
  }
  const MCP_JSON = JSON.stringify({
    mcpServers: { j: { command: 'tool', env: { K: '${TOKEN}' } } },
  });

  test('expands templates, makes commands absolute, reads .mcp.json for non-Claude harnesses', async () => {
    const { d } = deps({ '/w/.mcp.json': MCP_JSON }, ['/usr/bin/tool', '/bin/npx']);
    const r = await resolveMcpServers(
      input({
        globalServers: {
          g: { url: '${workspaceFolder}/x', headers: { Authorization: 'Bearer ${env:TOKEN}' } },
          rel: { command: './bin/srv', args: ['${cwd}'] },
        },
        harnessServers: { h: { command: 'npx', args: ['-y', 'pkg'] } },
      }),
      d,
    );
    assert.deepEqual(r.skipped, []);
    assert.deepEqual(r.servers, [
      { transport: 'stdio', name: 'j', command: '/usr/bin/tool', args: [], env: { K: 't' } },
      { transport: 'http', name: 'g', url: '/w/x', headers: { Authorization: 'Bearer t' } },
      { transport: 'stdio', name: 'rel', command: '/w/bin/srv', args: ['/w'], env: {} },
      { transport: 'stdio', name: 'h', command: '/bin/npx', args: ['-y', 'pkg'], env: {} },
    ]);
  });

  test('Claude Agent skips .mcp.json; a command not on PATH is skipped with a reason', async () => {
    const { d } = deps({ '/w/.mcp.json': MCP_JSON });
    const r = await resolveMcpServers(
      input({ harnessId: 'claude-agent', globalServers: { x: { command: 'missing' } } }),
      d,
    );
    assert.deepEqual(r.servers, []);
    assert.deepEqual(r.skipped, [{ name: 'x', reason: 'command "missing" not found on PATH' }]);
  });

  test('invalid .mcp.json is warned about, not thrown', async () => {
    const { d, warnings } = deps({ '/w/.mcp.json': '{nope' });
    const r = await resolveMcpServers(input(), d);
    assert.deepEqual(r.servers, []);
    assert.match(warnings[0] ?? '', /\.mcp\.json: not valid JSON/);
  });

  test('Windows: finds npx.cmd on Path', async () => {
    const { d } = deps({}, ['C:\\node\\npx.cmd']);
    const r = await resolveMcpServers(
      input({
        platform: 'win32',
        cwd: 'C:\\w',
        vars: { userHome: 'C:\\u', cwd: 'C:\\w', env: { Path: 'C:\\node' } },
        globalServers: { n: { command: 'npx' } },
      }),
      d,
    );
    assert.equal(r.servers[0]?.transport === 'stdio' && r.servers[0].command, 'C:\\node\\npx.cmd');
  });

  test('filterBySupport sends advertised transports and explains the rest', () => {
    const r = filterBySupport([STDIO, HTTP, SSE], {
      stdio: true,
      http: true,
      sse: false,
      acp: false,
    });
    assert.deepEqual(r.sent, [STDIO, HTTP]);
    assert.deepEqual(r.skipped, [
      { name: 'old', reason: 'the agent does not support SSE MCP servers' },
    ]);
  });
});

suite('MCP servers (#66): wire format', () => {
  test('v1: stdio without type, env/headers as name/value lists, always an array', () => {
    assert.deepEqual(toV1McpServers(undefined), []);
    assert.deepEqual(toV1McpServers([STDIO, HTTP, SSE]), [
      {
        name: 'fs',
        command: '/usr/bin/mcp-fs',
        args: ['--root', '/w'],
        env: [{ name: 'TOKEN', value: 'secret-1' }],
      },
      {
        type: 'http',
        name: 'gh',
        url: 'https://example.test/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer secret-2' }],
      },
      { type: 'sse', name: 'old', url: 'https://example.test/sse', headers: [] },
    ]);
  });

  test('v2: every entry typed, empty lists and the field itself left out, no sse', () => {
    assert.deepEqual(toV2McpServers([]), {});
    assert.deepEqual(toV2McpServers([SSE]), {});
    assert.deepEqual(
      toV2McpServers([
        { ...STDIO, args: [], env: {} },
        { ...HTTP, headers: {} },
      ]),
      {
        mcpServers: [
          { type: 'stdio', name: 'fs', command: '/usr/bin/mcp-fs' },
          { type: 'http', name: 'gh', url: 'https://example.test/mcp' },
        ],
      },
    );
  });
});

interface Rig {
  service: SessionService;
  store: SessionStore;
  logger: MemoryLogger;
  sinks: MemorySink[];
  skipped: [string, SkippedMcpServer[]][];
  connections: AcpConnection[];
}

/** A "window" over shared persistence; the harness id is the mock scenario name (`-v2` → ACP v2). */
function window(kv: Map<string, unknown>, cacheDir: string, servers: McpServerSpec[]): Rig {
  const logger = new MemoryLogger();
  const store = new SessionStore({ logger, debounceMs: 1 });
  const broker = new ScriptedBroker();
  const tracking = new TrackingBroker(store, broker);
  tracking.setInner(broker);
  const connections: AcpConnection[] = [];
  const sinks: MemorySink[] = [];
  const skipped: [string, SkippedMcpServer[]][] = [];
  const service = new SessionService({
    store,
    logger,
    records: new RecordPersistence(
      {
        get: (k) => kv.get(k),
        update: (k, v) => {
          kv.set(k, v);
          return Promise.resolve();
        },
      },
      1,
    ),
    transcripts: new TranscriptCache(cacheDir, logger, 1),
    mcpServers: () => Promise.resolve({ servers, skipped: [] }),
    onMcpServersSkipped: (harnessId, s) => skipped.push([harnessId, s]),
    connections: {
      connect: async (harnessId, cwd) => {
        const c = await AcpConnection.start({
          harnessId,
          harnessName: harnessId,
          launch: mockLaunch(harnessId),
          processCwd: cwd,
          preferV2: harnessId.endsWith('-v2'),
          clientInfo: { name: 'test', title: 'Test', version: '0' },
          trafficLog: new TrafficLog(
            harnessId,
            1,
            () => {
              const sink = new MemorySink();
              sinks.push(sink);
              return sink;
            },
            () => 'trace',
          ),
          files: new NodeFileAccess(),
          broker: () => tracking,
          logger,
        });
        connections.push(c);
        return c;
      },
    },
  });
  return { service, store, logger, sinks, skipped, connections };
}

async function closeWindow(rig: Rig): Promise<void> {
  await rig.service.dispose();
  for (const c of rig.connections) await c.shutdown();
}

/** The mock's echoes of the `mcpServers` it received with the last setup request (parsed, or `none`). */
function echoes(store: SessionStore, id: string): unknown[] {
  return (store.get(id)?.transcript ?? []).flatMap((t) => {
    if (t.kind !== 'message' || t.role !== 'agent' || !t.text.startsWith('mcp-servers:')) return [];
    const value = t.text.slice('mcp-servers:'.length);
    return [value === 'none' ? value : (JSON.parse(value) as unknown)];
  });
}

suite('MCP servers (#66): sent on new and resume (mock agent)', function () {
  this.timeout(30_000);
  let dir: string;
  let cacheDir: string;
  const rigs: Rig[] = [];

  setup(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-mcp-')));
    cacheDir = path.join(dir, '.cache');
  });

  teardown(async () => {
    for (const r of rigs.splice(0)) await closeWindow(r);
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function roundTrip(scenario: string, servers: McpServerSpec[]) {
    const kv = new Map<string, unknown>();
    const before = window(kv, cacheDir, servers);
    rigs.push(before);
    const s = await before.service.startSession(scenario, dir);
    await before.service.prompt(s.id, 'go');
    const first = echoes(before.store, s.id);
    const skipped = [...before.skipped];
    const traffic = before.sinks.flatMap((k) => k.lines).join('\n');
    await closeWindow(rigs.pop()!);
    const after = window(kv, cacheDir, servers);
    rigs.push(after);
    await after.service.restore();
    assert.equal(await after.service.reconnect(s.id), 'resumed');
    const seen = echoes(after.store, s.id).length;
    await after.service.prompt(s.id, 'again');
    return {
      first,
      second: echoes(after.store, s.id).slice(seen),
      skipped: [...skipped, ...after.skipped],
      traffic: `${traffic}\n${after.sinks.flatMap((k) => k.lines).join('\n')}`,
    };
  }

  const stdio = (): McpServerSpec => ({ ...STDIO, command: process.execPath });

  test('v1: stdio and http sent (sse not advertised: skipped and reported); secrets redacted in the log', async () => {
    const r = await roundTrip('mcp-v1', [stdio(), HTTP, SSE]);
    const expected = toV1McpServers([stdio(), HTTP]);
    assert.deepEqual(r.first, [expected]);
    assert.deepEqual(r.second, [expected], 'sent again on session/resume');
    assert.deepEqual(r.skipped, [
      ['mcp-v1', [{ name: 'old', reason: 'the agent does not support SSE MCP servers' }]],
      ['mcp-v1', [{ name: 'old', reason: 'the agent does not support SSE MCP servers' }]],
    ]);
    // The mock's own `mcp-servers:` echo (agent message text) repeats what it got; the setup requests must not.
    const requests = r.traffic
      .split('\n')
      .filter((l) => !l.includes('mcp-servers:'))
      .join('\n');
    assert.match(requests, /mcpServers/);
    assert.ok(requests.includes(REDACTED));
    assert.doesNotMatch(requests, /secret-1|secret-2/);
  });

  test('v2: typed entries sent on session/new and session/resume', async () => {
    const r = await roundTrip('mcp-v2', [stdio(), HTTP]);
    const expected = toV2McpServers([stdio(), HTTP]).mcpServers;
    assert.deepEqual(r.first, [expected]);
    assert.deepEqual(r.second, [expected]);
    assert.deepEqual(r.skipped, []);
  });

  test('v2 without MCP capabilities: nothing sent (the field is left out), all reported', async () => {
    const r = await roundTrip('mcp-none-v2', [stdio(), HTTP]);
    assert.deepEqual(r.first, ['none']);
    assert.deepEqual(r.second, ['none']);
    assert.equal(r.skipped[0]?.[1].length, 2);
  });

  test('v1 without servers configured: an empty list, as before', async () => {
    const r = await roundTrip('mcp-v1', []);
    assert.deepEqual(r.first, [[]]);
    assert.deepEqual(r.skipped, []);
  });
});
