import assert from 'node:assert/strict';
import {
  MARKDOWN,
  promptFileName,
  promptPath,
  sessionOfPromptPath,
} from '../../src/chat/promptPaths';

suite('Prompt editor paths (#94)', () => {
  test('the file name names the session and has the format extension', () => {
    assert.equal(promptFileName('Fix the login bug'), 'Prompt - Fix the login bug.md');
    assert.equal(promptFileName('x', MARKDOWN), 'Prompt - x.md');
  });

  test('characters not allowed in file names become dashes; blank titles fall back', () => {
    assert.equal(promptFileName('a/b\\c: "d"?'), 'Prompt - a-b-c- -d-.md');
    assert.equal(promptFileName('tab\there\nnew'), 'Prompt - tab-here-new.md');
    assert.equal(promptFileName('  '), 'Prompt - session.md');
    assert.equal(promptFileName('///'), 'Prompt - -.md');
  });

  test('long titles are cut with an ellipsis', () => {
    const name = promptFileName('x'.repeat(200));
    assert.equal(name, `Prompt - ${'x'.repeat(59)}….md`);
  });

  test('the session id round-trips through the path, also with slashes and spaces', () => {
    for (const id of ['abc-123', 'a/b c', 'ünï%code']) {
      const p = promptPath(id, 7, promptFileName('t'));
      assert.equal(sessionOfPromptPath(p), id);
    }
  });

  test('other paths belong to no session', () => {
    assert.equal(sessionOfPromptPath('/'), undefined);
    assert.equal(sessionOfPromptPath('/abc'), undefined);
    assert.equal(sessionOfPromptPath('/abc/x/Prompt.md'), undefined);
    assert.equal(sessionOfPromptPath('/abc/1/a/b.md'), undefined);
    assert.equal(sessionOfPromptPath('/%E0%A4%A/1/p.md'), undefined);
  });
});
