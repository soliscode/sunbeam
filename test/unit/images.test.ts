import assert from 'node:assert/strict';
import { blocksText } from '../../src/model/adapters/common';
import { base64Bytes, withoutImageData } from '../../src/model/images';
import { cacheSnapshot } from '../../src/model/persistence';
import { promptContent } from '../../src/model/SessionService';
import { emptySessionData, type SessionNode } from '../../src/model/types';

const PNG = 'iVBORw0KGgo=';

suite('Image attachments (#59)', () => {
  const image = { uri: '', name: 'image.png', image: { data: PNG, mimeType: 'image/png' } };

  test('an image becomes an ACP image block when the agent accepts images', () => {
    const r = promptContent({ promptEmbeddedContext: false, promptImage: true }, 'look', [
      image,
      { uri: 'file:///w/shot.jpg', name: 'shot.jpg', image: { data: PNG, mimeType: 'image/jpeg' } },
    ]);
    assert.equal(r.skippedImages, 0);
    assert.deepEqual(r.input, [
      { type: 'text', text: 'look' },
      { type: 'image', data: PNG, mimeType: 'image/png' },
      { type: 'image', data: PNG, mimeType: 'image/jpeg', uri: 'file:///w/shot.jpg' },
    ]);
  });

  test('images are left out and counted when the agent does not accept them', () => {
    const r = promptContent({ promptEmbeddedContext: true, promptImage: false }, 'look', [
      image,
      { uri: 'file:///w/a.ts', name: 'a.ts' },
    ]);
    assert.equal(r.skippedImages, 1);
    assert.deepEqual(r.blocks, [{ type: 'resource_link', uri: 'file:///w/a.ts', name: 'a.ts' }]);
  });

  test('base64Bytes counts decoded bytes', () => {
    assert.equal(base64Bytes(''), 0);
    assert.equal(base64Bytes('YQ=='), 1);
    assert.equal(base64Bytes('YWI='), 2);
    assert.equal(base64Bytes('YWJj'), 3);
  });

  test('withoutImageData drops data from image blocks, also inside tool call content', () => {
    const text = { type: 'text', text: 'hi' };
    const same = [text];
    assert.equal(withoutImageData(same), same, 'unchanged arrays are returned as is');
    assert.equal(withoutImageData(undefined as unknown[] | undefined), undefined);
    assert.deepEqual(
      withoutImageData([
        text,
        { type: 'image', data: 'YWJj', mimeType: 'image/png' },
        { type: 'content', content: { type: 'image', data: 'YQ==', mimeType: 'image/webp' } },
      ]),
      [
        text,
        { type: 'image', mimeType: 'image/png', bytes: 3 },
        { type: 'content', content: { type: 'image', mimeType: 'image/webp', bytes: 1 } },
      ],
    );
  });

  test('agent image blocks are attachments, not text', () => {
    const block = { type: 'image', data: PNG, mimeType: 'image/png' };
    assert.deepEqual(blocksText([{ type: 'text', text: 'Here:' }, block]), {
      text: 'Here:',
      attachments: [block],
    });
  });

  test('the transcript cache keeps image placeholders, not image data', () => {
    const node = { ...emptySessionData('s'), kind: 'session' } as unknown as SessionNode;
    const block = { type: 'image', data: 'YWJj', mimeType: 'image/png' };
    node.transcript.push(
      { kind: 'message', role: 'user', text: 'see', attachments: [block] },
      { kind: 'toolCall', toolCallId: 't1' },
    );
    node.toolCalls.set('t1', {
      toolCallId: 't1',
      title: 'Screenshot',
      status: 'completed',
      content: [{ type: 'content', content: block }],
      locations: [],
    });
    const snap = cacheSnapshot(node, 10);
    const msg = snap.items[0];
    assert.ok(msg?.kind === 'message');
    assert.deepEqual(msg.attachments, [{ type: 'image', mimeType: 'image/png', bytes: 3 }]);
    assert.deepEqual(snap.toolCalls[0]?.content, [
      { type: 'content', content: { type: 'image', mimeType: 'image/png', bytes: 3 } },
    ]);
    assert.equal(
      (node.transcript[0] as { attachments: unknown[] }).attachments[0],
      block,
      'live data kept',
    );
  });
});
