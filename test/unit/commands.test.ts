import assert from 'node:assert/strict';
import { isClearCommand, settingsCommand } from '../../src/model/commands';
import { SessionStore } from '../../src/model/SessionStore';
import { MemoryLogger } from '../support/fakes';

function session(commands: string[]) {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(
    {
      id: 's',
      harnessId: 'claude-agent',
      cwd: '/work/s',
      additionalDirectories: [],
      pinned: false,
      archived: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    },
    { connected: true, protocolVersion: 1 },
  );
  store.apply('s', [
    { type: 'CommandsChanged', commands: commands.map((name) => ({ name })) },
    {
      type: 'ConfigOptionsReplaced',
      options: [
        {
          id: 'fast',
          name: 'Fast mode',
          category: 'speed',
          type: 'boolean',
          currentValue: false,
          choices: [],
          grouped: false,
        },
      ],
    },
    {
      type: 'ModesReplaced',
      modes: {
        current: 'default',
        available: [
          { id: 'default', name: 'Ask' },
          { id: 'plan', name: 'Plan' },
        ],
      },
    },
  ]);
  store.flush();
  return store.getSession('s')!;
}

suite('slash commands (#41, #56)', () => {
  test('/clear is recognized with or without arguments', () => {
    assert.ok(isClearCommand('  /clear'));
    assert.ok(isClearCommand('/clear now'));
    assert.ok(!isClearCommand('/clearly'));
  });

  test('settings commands: boolean options and legacy modes', () => {
    const s = session(['fast', 'mode']);
    assert.deepEqual(settingsCommand(s, '/fast on'), {
      optionId: 'fast',
      value: true,
      optionName: 'Fast mode',
      valueName: 'On',
    });
    assert.equal(settingsCommand(s, '/fast OFF')?.value, false);
    assert.equal(settingsCommand(s, '/fast maybe'), undefined, 'not a boolean value');
    assert.equal(
      settingsCommand(s, '/mode plan')?.optionId,
      '__legacy_mode',
      'legacy modes stand in',
    );
    assert.equal(settingsCommand(s, '/mode'), undefined, 'no value: the agent answers it');
    assert.equal(settingsCommand(s, 'fast on'), undefined, 'not a slash command');
  });

  test('only commands the agent advertises', () => {
    const s = session([]);
    assert.equal(settingsCommand(s, '/fast on'), undefined);
    assert.equal(settingsCommand(s, '/mode plan'), undefined);
  });
});
