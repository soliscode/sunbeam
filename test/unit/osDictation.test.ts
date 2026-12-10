import assert from 'node:assert/strict';
import { failureMessage, macFailure } from '../../src/chat/osDictation';

suite('OS dictation (#128)', () => {
  test('macOS: a clicked Start Dictation item is a start; anything else is explained', () => {
    assert.equal(macFailure({ stdout: 'started\n' }), undefined);
    assert.equal(macFailure({ stdout: 'noMenuItem\n' }), 'noMenuItem');
    // Accessibility not granted, and Automation of System Events refused.
    assert.equal(
      macFailure({ stdout: '', error: 'osascript is not allowed assistive access. (-1719)' }),
      'permission',
    );
    assert.equal(macFailure({ stdout: '', error: 'execution error (-25211)' }), 'permission');
    assert.equal(
      macFailure({
        stdout: '',
        error: 'Not authorized to send Apple events to System Events. (-1743)',
      }),
      'permission',
    );
    assert.equal(macFailure({ stdout: '', error: 'spawn osascript ENOENT' }), 'failed');
  });

  test('every failure says how to dictate by hand; macOS ones open the right settings', () => {
    const permission = failureMessage('permission', 'darwin');
    assert.match(permission.text, /Accessibility/);
    assert.match(permission.text, /Dictation shortcut/);
    assert.ok(permission.action);
    assert.equal(permission.action.label, 'Open Accessibility Settings');
    assert.match(permission.action.url, /^x-apple\.systempreferences:.*Privacy_Accessibility$/);

    const noItem = failureMessage('noMenuItem', 'darwin');
    assert.match(noItem.text, /Turn on Dictation/);
    assert.equal(noItem.action?.label, 'Open Keyboard Settings');

    assert.match(failureMessage('unsupported', 'linux').text, /no built-in dictation/);
    assert.equal(failureMessage('unsupported', 'linux').action, undefined);
    assert.match(failureMessage('failed', 'win32').text, /Win\+H/);
    assert.match(failureMessage('failed', 'darwin').text, /Edit → Start Dictation/);
  });
});
