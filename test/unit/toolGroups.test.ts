import assert from 'node:assert/strict';
import {
  groupSummary,
  staysVisible,
  toolGroups,
  type ToolRow,
} from '../../src/chat/webview/toolGroups';

const t = (id: string, status: string, title = id): ToolRow => ({
  id,
  kind: 'tool',
  status,
  title,
});
const other = (id: string, kind = 'agent'): ToolRow => ({ id, kind });

suite('hidden tool calls (#81)', () => {
  test('consecutive tool calls form a run; any other item ends it', () => {
    const groups = toolGroups([
      other('u', 'user'),
      t('a', 'completed'),
      t('b', 'completed'),
      other('m'),
      t('c', 'completed'),
      other('p', 'permission'),
      t('d', 'failed'),
    ]);
    assert.deepEqual(
      groups.map((g) => g.ids),
      [['a', 'b'], ['c'], ['d']],
    );
    assert.deepEqual(toolGroups([other('u'), other('m')]), []);
  });

  test('the running line shows the newest tool in progress, else the newest pending one', () => {
    assert.equal(
      toolGroups([t('a', 'completed'), t('b', 'in_progress', 'Run b'), t('c', 'pending', 'C')])[0]
        ?.running,
      'Run b',
    );
    assert.equal(
      toolGroups([t('a', 'completed'), t('b', 'pending', 'Wait b')])[0]?.running,
      'Wait b',
    );
    assert.equal(toolGroups([t('a', 'completed'), t('b', 'failed')])[0]?.running, undefined);
    assert.equal(toolGroups([t('a', 'in_progress', '')])[0]?.running, 'Tool call', 'no title');
  });

  test('the count includes failures and says how many failed', () => {
    const [g] = toolGroups([
      t('a', 'completed'),
      t('b', 'failed'),
      t('c', 'completed'),
      t('d', 'cancelled'),
      t('e', 'completed'),
    ]);
    assert.ok(g);
    assert.equal(groupSummary(g), '5 tool calls, 1 failure');
    assert.equal(groupSummary({ total: 1, failed: 0 }), '1 tool call');
    assert.equal(groupSummary({ total: 3, failed: 0 }), '3 tool calls');
    assert.equal(groupSummary({ total: 3, failed: 2 }), '3 tool calls, 2 failures');
  });

  test('only failed tool calls keep their card', () => {
    assert.equal(staysVisible('failed'), true);
    for (const s of ['completed', 'in_progress', 'pending', 'cancelled', undefined])
      assert.equal(staysVisible(s), false, String(s));
  });
});
