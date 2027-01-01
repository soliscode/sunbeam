/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { SLACK_READ_POST_SCOPES, suggestedScopes } from '../../src/chat/webview/mcpManagerProtocol';
import { ManagedMcpServers } from '../../src/mcp/ManagedMcpServers';
import {
  configuredServers,
  EMPTY_SERVER_FORM,
  entryFromForm,
  formFromEntry,
  formProblems,
  scopeList,
  type McpServerForm,
} from '../../src/mcp/mcpServerCatalog';
import { type McpServerEntry, parseMcpServers } from '@soliscode/sunbeam-core/mcp/mcpServers';

const SLACK = 'https://mcp.slack.com/mcp';

function parse(entry: unknown) {
  const warnings: string[] = [];
  const parsed = parseMcpServers({ slack: entry }, 'test', 'settings', (m) => warnings.push(m)).get(
    'slack',
  );
  return { parsed, warnings };
}

function memento() {
  const kv = new Map<string, unknown>();
  return {
    get: (k: string) => kv.get(k),
    update: (k: string, v: unknown) => {
      kv.set(k, v);
      return Promise.resolve();
    },
  };
}

/** The entry, which must be an http one. */
function http(entry: McpServerEntry | null | undefined) {
  if (entry?.transport !== 'http')
    throw new Error(`expected an http entry, got ${JSON.stringify(entry)}`);
  return entry;
}

const form = (over: Partial<McpServerForm>): McpServerForm => ({
  ...EMPTY_SERVER_FORM,
  name: 'slack',
  transport: 'http',
  url: SLACK,
  ...over,
});
const check = { scope: 'managed' as const, taken: new Set<string>() };

suite('MCP OAuth sign-in (#388): server entries', () => {
  test('an http entry with oauth parses: client ID trimmed, scopes deduplicated, absent scopes empty', () => {
    const a = parse({
      url: SLACK,
      oauth: { clientId: ' 123.456 ', scopes: ['chat:write', 'chat:write', 'users:read'] },
    });
    assert.deepEqual(a.warnings, []);
    assert.deepEqual(http(a.parsed).oauth, {
      clientId: '123.456',
      scopes: ['chat:write', 'users:read'],
    });
    const b = parse({ type: 'http', url: SLACK, oauth: { clientId: 'abc' } });
    assert.deepEqual(http(b.parsed).oauth, { clientId: 'abc', scopes: [] });
    const none = parse({ url: SLACK });
    assert.equal('oauth' in http(none.parsed), false);
  });

  test('invalid oauth leaves the server out with a warning', () => {
    const cases: [unknown, RegExp][] = [
      [{ type: 'sse', url: SLACK, oauth: { clientId: 'a' } }, /only http servers/],
      [{ url: SLACK, oauth: 'abc' }, /expected \{"clientId"/],
      [{ url: SLACK, oauth: { scopes: [] } }, /clientId: expected/],
      [{ url: SLACK, oauth: { clientId: 'a b' } }, /clientId: expected/],
      [{ url: SLACK, oauth: { clientId: '  ' } }, /clientId: expected/],
      [{ url: SLACK, oauth: { clientId: 'a', scopes: 'chat:write' } }, /scopes: expected/],
      [{ url: SLACK, oauth: { clientId: 'a', scopes: ['chat write'] } }, /scopes: expected/],
      [{ url: SLACK, oauth: { clientId: 'a', scopes: ['a"b'] } }, /scopes: expected/],
      [{ url: SLACK, oauth: { clientId: 'a', scopes: [1] } }, /scopes: expected/],
    ];
    for (const [entry, warning] of cases) {
      const r = parse(entry);
      assert.equal(r.parsed, undefined, JSON.stringify(entry));
      assert.equal(r.warnings.length, 1, JSON.stringify(entry));
      assert.match(r.warnings[0] ?? '', warning);
    }
  });

  test('a managed server keeps its oauth field; unknown oauth fields are dropped', async () => {
    const managed = new ManagedMcpServers(memento());
    await managed.set('slack', {
      type: 'http',
      url: SLACK,
      oauth: { clientId: '123.456', scopes: ['chat:write'], clientSecret: 'x' },
    });
    assert.deepEqual(managed.all()['slack'], {
      type: 'http',
      url: SLACK,
      headers: {},
      oauth: { clientId: '123.456', scopes: ['chat:write'] },
    });
    await assert.rejects(
      managed.set('bad', { type: 'sse', url: SLACK, oauth: { clientId: 'a' } }),
      /only http servers/,
    );
  });

  test('form ↔ entry: the fields round-trip; no client ID writes no oauth', () => {
    const entry = entryFromForm(
      form({ clientId: ' 123.456 ', scopes: 'chat:write, users:read  chat:write' }),
    );
    assert.deepEqual(entry, {
      type: 'http',
      url: SLACK,
      oauth: { clientId: '123.456', scopes: ['chat:write', 'users:read'] },
    });
    const back = formFromEntry('slack', entry);
    assert.equal(back.clientId, '123.456');
    assert.equal(back.scopes, 'chat:write users:read');
    assert.equal('oauth' in entryFromForm(form({ clientId: '  ', scopes: '' })), false);
    // A Client ID left in the form of a server switched to sse or stdio is not written.
    assert.equal('oauth' in entryFromForm(form({ transport: 'sse', clientId: 'a' })), false);
    assert.equal(
      'oauth' in entryFromForm(form({ transport: 'stdio', command: 'x', clientId: 'a' })),
      false,
    );
    // Tolerant of a broken stored entry.
    const broken = formFromEntry('x', { url: SLACK, oauth: { clientId: 5, scopes: ['a', 3] } });
    assert.equal(broken.clientId, '');
    assert.equal(broken.scopes, 'a');
    assert.equal(formFromEntry('x', { url: SLACK, oauth: [] }).clientId, '');
  });

  test('form problems: scopes need a client ID; only http; no spaces or bad scope characters', () => {
    assert.deepEqual(formProblems(form({ clientId: '123.456', scopes: 'chat:write' }), check), []);
    assert.deepEqual(formProblems(form({ scopes: 'chat:write' }), check), [
      'Scopes need a Client ID.',
    ]);
    assert.deepEqual(formProblems(form({ transport: 'sse', clientId: 'a' }), check), [
      'Only http servers can sign in with a Client ID.',
    ]);
    assert.deepEqual(formProblems(form({ clientId: 'ä1' }), check), [
      'The Client ID must not contain spaces or non-ASCII characters.',
    ]);
    assert.deepEqual(formProblems(form({ clientId: 'a', scopes: 'ok "bad" b\\c' }), check), [
      'Scopes: not valid: "bad", b\\c.',
    ]);
    // #388 review: the token goes only over https (or to localhost).
    const https =
      'A server that signs in needs an https URL: over http its token could be read on the way.';
    assert.deepEqual(
      formProblems(form({ clientId: 'a', url: 'http://mcp.example.com/mcp' }), check),
      [https],
    );
    assert.deepEqual(
      formProblems(form({ clientId: 'a', url: 'HTTP://[2001:db8::1]/mcp' }), check),
      [https],
    );
    // Parsed as sessions parse it: `http:host` is plain http too (second review).
    for (const url of [
      'http:mcp.example.com/mcp',
      'http:/mcp.example.com/mcp',
      'http:\\\\mcp.example.com/mcp',
    ])
      assert.deepEqual(formProblems(form({ clientId: 'a', url }), check), [https], url);
    for (const url of ['http://localhost:9/mcp', 'http://127.0.0.1/mcp', 'http://[::1]:9/mcp'])
      assert.deepEqual(formProblems(form({ clientId: 'a', url }), check), [], url);
    assert.deepEqual(formProblems(form({ url: 'http://mcp.example.com/mcp' }), check), []);
  });

  test('the row summary says the server signs in; the client ID is not a secret', () => {
    const rows = configuredServers(undefined, undefined, {
      slack: { type: 'http', url: SLACK, oauth: { clientId: '123.456' } },
    });
    const row = rows.at(0);
    assert.ok(row);
    assert.equal(row.summary, `${SLACK} · OAuth sign-in`);
    assert.deepEqual(row.problems, []);
    assert.equal(row.form.clientId, '123.456');
  });

  test('scope list and Slack prefill', () => {
    assert.deepEqual(scopeList(' a,b  a\nc, '), ['a', 'b', 'c']);
    assert.deepEqual(scopeList(''), []);
    assert.equal(suggestedScopes(SLACK), SLACK_READ_POST_SCOPES.join(' '));
    assert.equal(
      suggestedScopes(' https://mcp.slack.com/other '),
      SLACK_READ_POST_SCOPES.join(' '),
    );
    assert.equal(suggestedScopes('https://example.com/mcp'), '');
    assert.equal(suggestedScopes('not a url'), '');
    assert.equal(SLACK_READ_POST_SCOPES.includes('chat:write'), true);
  });
});
