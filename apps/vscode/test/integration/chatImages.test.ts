/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../../../../test/support/fakes';
import { mockLaunch } from '../../../../test/support/mockAgent';
import { solidPng } from '../support/png';

const EXTENSION_ID = 'soliscode.sunbeam';
const ONE_PIXEL = solidPng(1, 1);

/** #59: pasted and dropped images become attachments, go out as ACP image blocks and render inline. */
suite('Chat images (integration, #59)', function () {
  this.timeout(90_000);
  let api: SunbeamApi;
  let workspace: string;
  let tmp: string;
  const config = () => vscode.workspace.getConfiguration('sunbeam');
  const rendered = (id: string) => api.chat.rendered(id);
  const agentSaid = (id: string, text: string) =>
    rendered(id)?.items.some((i) => i.kind === 'agent' && i.text.includes(text)) === true;

  async function open(harnessId: string): Promise<string> {
    const id = (await api.sessions.startSession(harnessId, workspace)).id;
    api.chat.open(id);
    await waitFor(() => rendered(id)?.composerEnabled === true, 10_000, 'composer ready');
    return id;
  }

  async function send(id: string, text: string): Promise<void> {
    api.chat.testInput(id, text);
    await waitFor(() => rendered(id)?.input === text, 10_000, `typed "${text}"`);
    api.chat.testKey(id, 'Enter');
  }

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<SunbeamApi>(EXTENSION_ID);
    assert.ok(ext);
    api = await ext.activate();
    workspace = vscode.workspace.workspaceFolders![0]!.uri.fsPath;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-images-test-'));
    api.setInteractionBroker(undefined);
    const harness = (id: string, scenario: string) => {
      const launch = mockLaunch(scenario);
      return { id, displayName: id, command: launch.command, args: launch.args, env: launch.env };
    };
    await config().update(
      'harnesses',
      [
        harness('mock-images', 'images-v1'),
        harness('mock-images-v2', 'images-v2'),
        harness('mock-no-images', 'images-none'),
        harness('mock-images-busy', 'images-busy'),
      ],
      vscode.ConfigurationTarget.Global,
    );
    await waitFor(() => !!api.registry.get('mock-no-images'), 5000, 'image harnesses');
  });

  suiteTeardown(async () => {
    for (const s of api.store.topLevel()) if (s.connected) await api.sessions.close(s.id);
    await config().update('harnesses', undefined, vscode.ConfigurationTarget.Global);
    await config().update('experimental.protocolV2', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test('v1: paste and drop attach thumbnails; large images are resized; images render inline', async () => {
    const id = await open('mock-images');
    api.chat.testPaste(id, [{ name: 'image.png', mimeType: 'image/png', data: ONE_PIXEL }]);
    await waitFor(() => rendered(id)?.images?.thumbnails === 1, 10_000, 'pasted image chip');
    // Wider than 2000 px: resized in the webview before it is attached.
    api.chat.testDrop(id, {
      files: [{ name: 'wide.png', mimeType: 'image/png', data: solidPng(2500, 8) }],
    });
    await waitFor(() => rendered(id)?.images?.thumbnails === 2, 10_000, 'dropped image chip');
    assert.deepEqual(rendered(id)?.attachments, ['image.png', 'wide.png']);

    await send(id, 'what is wrong here?');
    await waitFor(
      () => agentSaid(id, 'prompt-blocks:text,image/png:1x1,image/png:2000x6'),
      10_000,
      'the agent got both images as image blocks, the wide one resized',
    );
    assert.equal(rendered(id)?.images?.thumbnails, 0, 'chips cleared after sending');
    // Two thumbnails in the user message, the tool call's screenshot and the agent's image.
    await waitFor(() => rendered(id)?.images?.inline === 4, 10_000, 'inline images');
    assert.equal(rendered(id)?.images?.placeholders, 0);
    // The agent re-sent the screenshot (same image in a later tool_call_update) and showed it again in its
    // message: the webview keeps one copy per distinct image (pasted, resized, screenshot), none twice.
    await waitFor(() => agentSaid(id, 'Screenshot re-sent.'), 10_000, 'the re-send arrived');
    assert.equal(rendered(id)?.images?.inline, 4);
    assert.equal(rendered(id)?.images?.stored, 3);

    // Clicking the agent's image previews it in VS Code (#187: a file card; a temp file in a private sunbeam-files-* folder).
    api.chat.testClick(id, '.message.agent .image-button');
    await waitFor(
      () =>
        vscode.window.tabGroups.all
          .flatMap((g) => g.tabs)
          .some((t) => {
            const input = t.input as { uri?: vscode.Uri } | undefined;
            return input?.uri?.fsPath.includes(`${path.sep}sunbeam-files-`) === true;
          }),
      10_000,
      'image opened in an editor',
    );
  });

  test('v1: Explorer drops attach images as images and other files as file references', async () => {
    const id = await open('mock-images');
    const shot = path.join(tmp, 'shot.png');
    const notes = path.join(tmp, 'notes.txt');
    await fs.writeFile(shot, Buffer.from(ONE_PIXEL, 'base64'));
    await fs.writeFile(notes, 'notes\n');
    api.chat.testDrop(id, {
      uris: [vscode.Uri.file(shot).toString(), vscode.Uri.file(notes).toString()],
    });
    await waitFor(() => rendered(id)?.attachments.length === 2, 10_000, 'two chips');
    assert.equal(rendered(id)?.images?.thumbnails, 1, 'only the image has a thumbnail');
    await send(id, 'compare');
    await waitFor(
      () =>
        agentSaid(id, `image/png:1x1@${vscode.Uri.file(shot).toString()}`) &&
        agentSaid(id, 'resource_link'),
      10_000,
      'image block with its file URI, and a resource link for the text file',
    );
  });

  test('queued prompts handed back keep at most 10 images, with a notice for the rest', async () => {
    const id = await open('mock-images-busy');
    await send(id, 'start');
    await waitFor(() => api.store.get(id)?.state === 'running', 10_000, 'turn running');
    const six = Array.from({ length: 6 }, (_, i) => ({
      name: `shot${i}.png`,
      mimeType: 'image/png',
      data: ONE_PIXEL,
    }));
    for (const batch of ['first batch', 'second batch']) {
      api.chat.testPaste(id, six);
      await waitFor(() => rendered(id)?.images?.thumbnails === 6, 10_000, `${batch} chips`);
      await send(id, batch);
      await waitFor(() => rendered(id)?.images?.thumbnails === 0, 10_000, `${batch} queued`);
    }
    assert.equal(api.store.getSession(id)?.queuedPrompts.length, 2);
    // Stop hands both queued prompts back as one draft: 12 images, only 10 fit.
    await api.sessions.cancel(id);
    await waitFor(() => rendered(id)?.images?.thumbnails === 10, 10_000, 'ten chips back');
    // #377: the host posts the chips before the notice, and the webview reports the chips as soon as they render:
    // the notice comes in a later report.
    const notice = '2 images were not put back: A prompt can carry at most 10 images.';
    await waitFor(() => rendered(id)?.composerNotice === notice, 10_000, 'notice for the rest');
    assert.equal(rendered(id)?.images?.thumbnails, 10, 'still ten chips');
  });

  test('#316: prompts saved by a closed window come back above the unsent draft, with their notices', async () => {
    const id = await open('mock-images');
    api.chat.testInput(id, 'unsent draft');
    await waitFor(() => rendered(id)?.input === 'unsent draft', 10_000, 'draft typed');
    api.store.restoreSavedPrompts(id, [
      { text: 'first queued', attachments: [] },
      { text: 'second queued', attachments: [], droppedImages: ['shot.png'] },
    ]);
    await waitFor(
      () => rendered(id)?.input === 'first queued\n\nsecond queued\n\nunsent draft',
      10_000,
      'queued prompts above the draft',
    );
    assert.equal(
      rendered(id)?.composerNotice,
      'shot.png was not kept when the window closed: attach it again.',
    );
    assert.equal(api.store.getSession(id)?.restoredDraft, undefined, 'taken by the chat panel');
    // The composer's draft (#281) holds it now: the store's saved copy goes.
    await waitFor(
      () => api.store.getSession(id)?.handedDraft === undefined,
      10_000,
      'handed draft confirmed',
    );
    // Stays (no 8 s timeout) until the text is edited.
    await new Promise((res) => setTimeout(res, 8500));
    assert.equal(
      rendered(id)?.composerNotice,
      'shot.png was not kept when the window closed: attach it again.',
    );
    api.chat.testInput(id, 'edited');
    await waitFor(() => rendered(id)?.composerNotice === '', 10_000, 'notice hidden on edit');
  });

  test('#369: the restore notice and a draft the hidden webview never saved come back when the tab shows again', async () => {
    const id = await open('mock-images');
    const notice = 'shot.png was not kept when the window closed: attach it again.';
    api.store.restoreSavedPrompts(id, [
      { text: 'first queued', attachments: [], droppedImages: ['shot.png'] },
    ]);
    await waitFor(() => rendered(id)?.composerNotice === notice, 10_000, 'notice shown');
    // Another chat in the same group hides this tab: VS Code destroys its webview.
    const other = await open('mock-images');
    await waitFor(() => rendered(id) === undefined, 10_000, 'tab hidden');
    // As if this tab had taken a draft just before it was hidden, without saving it.
    api.store.restoreSavedPrompts(id, [{ text: 'taken while hiding', attachments: [] }]);
    api.store.takeRestoredDraft(id);
    api.chat.open(id);
    await waitFor(
      () => rendered(id)?.input === 'taken while hiding\n\nfirst queued',
      10_000,
      'handed draft given again, above the saved draft',
    );
    assert.equal(rendered(id)?.composerNotice, notice, 'the sticky notice is shown again');
    await waitFor(
      () => api.store.getSession(id)?.handedDraft === undefined,
      10_000,
      'the new webview saved it',
    );
    api.chat.testInput(id, 'edited');
    await waitFor(() => rendered(id)?.composerNotice === '', 10_000, 'notice hidden on edit');
    api.chat.open(other);
    await waitFor(() => rendered(id) === undefined, 10_000, 'tab hidden again');
    api.chat.open(id);
    await waitFor(() => rendered(id)?.input === 'edited', 10_000, 'tab shown again');
    assert.equal(rendered(id)?.composerNotice, '', 'a dismissed notice stays dismissed');
  });

  test('#375: a handed draft given again before its webview saved it brings its chips once', async () => {
    const id = await open('mock-images');
    const shot = { mimeType: 'image/png', data: ONE_PIXEL };
    api.store.restoreSavedPrompts(id, [
      {
        text: 'with image',
        attachments: [{ uri: 'file:///shot.png', name: 'shot.png', image: shot }],
      },
    ]);
    // In one tick, so the webview cannot save the draft in between: the first `ready` hands the draft (its chip
    // added); the second, as from a new webview (the tab hidden and shown again), hands the same draft again.
    const first = api.chat.testReceive(id, { type: 'ready' });
    const second = api.chat.testReceive(id, { type: 'ready' });
    await Promise.all([first, second]);
    await waitFor(
      () => api.store.getSession(id)?.handedDraft === undefined,
      10_000,
      'saved by the webview',
    );
    await waitFor(() => rendered(id)?.images?.thumbnails !== undefined, 10_000, 'rendered');
    assert.equal(rendered(id)?.images?.thumbnails, 1, 'one chip, not one per hand-over');
  });

  test('#375: a prompt sent from the prompt editor hides the sticky restore notice', async () => {
    const id = await open('mock-images');
    const notice = 'shot.png was not kept when the window closed: attach it again.';
    api.store.restoreSavedPrompts(id, [
      { text: 'first queued', attachments: [], droppedImages: ['shot.png'] },
    ]);
    await waitFor(() => rendered(id)?.composerNotice === notice, 10_000, 'notice shown');
    api.chat.sendPrompt(id, 'sent from the prompt editor');
    await waitFor(() => rendered(id)?.composerNotice === '', 10_000, 'notice hidden');
    // Not shown again by the next webview either.
    const other = await open('mock-images');
    await waitFor(() => rendered(id) === undefined, 10_000, 'tab hidden');
    api.chat.open(id);
    await waitFor(() => rendered(id) !== undefined, 10_000, 'tab shown again');
    assert.equal(rendered(id)?.composerNotice, '', 'answered by the sent prompt');
    api.chat.open(other);
  });

  test('#379 review: a sticky notice shown right after a send that hid the last one is kept for the next webview', async () => {
    const id = await open('mock-images');
    const first = 'a.png was not kept when the window closed: attach it again.';
    const second = 'b.png was not kept when the window closed: attach it again.';
    api.store.restoreSavedPrompts(id, [{ text: 'one', attachments: [], droppedImages: ['a.png'] }]);
    await waitFor(() => rendered(id)?.composerNotice === first, 10_000, 'first notice shown');
    // In one tick: the send hides the notice; a new restore notice follows before the webview can answer the hide.
    api.store.restoreSavedPrompts(id, [{ text: 'two', attachments: [], droppedImages: ['b.png'] }]);
    api.chat.sendPrompt(id, 'sent from the prompt editor');
    await api.chat.testReceive(id, { type: 'ready' });
    await waitFor(() => rendered(id)?.composerNotice === second, 10_000, 'second notice shown');
    await new Promise((res) => setTimeout(res, 200));
    const other = await open('mock-images');
    await waitFor(() => rendered(id) === undefined, 10_000, 'tab hidden');
    api.chat.open(id);
    await waitFor(() => rendered(id) !== undefined, 10_000, 'tab shown again');
    await waitFor(
      () => rendered(id)?.composerNotice === second,
      10_000,
      'the new notice is kept for the next webview',
    );
    api.chat.open(other);
  });

  test('#379 review: a restore notice repeated with another one is shown once', async () => {
    const id = await open('mock-images');
    const maybe =
      'A queued prompt may already have been sent: check the chat before sending it again.';
    const images = 'c.png was not kept when the window closed: attach it again.';
    api.store.restoreSavedPrompts(id, [{ text: 'one', attachments: [], maybeSent: true }]);
    await waitFor(() => rendered(id)?.composerNotice === maybe, 10_000, 'first notice shown');
    api.store.restoreSavedPrompts(id, [
      { text: 'two', attachments: [], maybeSent: true, droppedImages: ['c.png'] },
    ]);
    await waitFor(
      () => rendered(id)?.composerNotice === `${maybe} ${images}`,
      10_000,
      'each sentence once',
    );
  });

  test('#369: a restored prompt without text is saved by the webview before its copy goes', async () => {
    const id = await open('mock-images');
    api.store.restoreSavedPrompts(id, [{ text: '', attachments: [], droppedImages: ['a.png'] }]);
    await waitFor(
      () =>
        rendered(id)?.composerNotice ===
        'a.png was not kept when the window closed: attach it again.',
      10_000,
      'notice shown',
    );
    await waitFor(
      () => api.store.getSession(id)?.handedDraft === undefined,
      10_000,
      'confirmed by the webview',
    );
  });

  test('a paste with text and an image pastes the text only (#145)', async () => {
    const id = await open('mock-images');
    // Excel, Word and Finder put text and an image on the clipboard: the image is not attached.
    api.chat.testPaste(id, [{ name: 'table.png', mimeType: 'image/png', data: ONE_PIXEL }], {
      'text/plain': 'a\tb\n1\t2',
      'text/html': '<table></table>',
    });
    // A browser's Copy Image: the image with HTML only, which the textarea cannot insert (review).
    api.chat.testPaste(id, [{ name: 'copied.png', mimeType: 'image/png', data: ONE_PIXEL }], {
      'text/html': '<img src="https://example.com/copied.png">',
    });
    api.chat.testPaste(id, [{ name: 'shot.png', mimeType: 'image/png', data: ONE_PIXEL }]);
    // Prepared asynchronously: either may attach first.
    await waitFor(
      () => rendered(id)?.attachments.length === 2,
      10_000,
      'the copied image and the screenshot attached',
    );
    assert.deepEqual(
      [...(rendered(id)?.attachments ?? [])].sort(),
      ['copied.png', 'shot.png'],
      'not the image that came with text',
    );
  });

  test('an agent without image support refuses pasted images with a notice', async () => {
    const id = await open('mock-no-images');
    api.chat.testPaste(id, [{ name: 'image.png', mimeType: 'image/png', data: ONE_PIXEL }]);
    await waitFor(
      () => rendered(id)?.composerNotice === 'This agent does not accept images.',
      10_000,
      'notice shown',
    );
    assert.deepEqual(rendered(id)?.attachments, []);
  });

  test('Shift+Cmd/Ctrl+V on an agent without image support says so, without reading the clipboard (#145)', async () => {
    const id = await open('mock-no-images');
    api.chat.testKey(id, 'V', { shift: true, mod: true });
    await waitFor(
      () => rendered(id)?.composerNotice === 'This agent does not accept images.',
      10_000,
      'notice shown',
    );
  });

  test('v2: an image prompt goes out as an image block and the echoed user message shows it', async () => {
    await config().update('experimental.protocolV2', true, vscode.ConfigurationTarget.Global);
    const id = await open('mock-images-v2');
    api.chat.testPaste(id, [{ name: 'image.png', mimeType: 'image/png', data: ONE_PIXEL }]);
    await waitFor(() => rendered(id)?.images?.thumbnails === 1, 10_000, 'pasted image chip');
    await send(id, 'look');
    await waitFor(() => agentSaid(id, 'prompt-blocks:text,image/png:1x1'), 10_000, 'image block');
    // The v2 `user_message` echo carries the image; plus the tool call's and the agent's image.
    await waitFor(() => rendered(id)?.images?.inline === 3, 10_000, 'inline images');
  });
});
