import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { type SunbeamApi } from '../../src/extension';
import { waitFor } from '../support/fakes';
import { mockLaunch } from '../support/mockAgent';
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

    // Clicking an image opens it in VS Code (a temp file under sunbeam-images).
    api.chat.testClick(id, '.message.agent .image-button');
    await waitFor(
      () =>
        vscode.window.tabGroups.all
          .flatMap((g) => g.tabs)
          .some((t) => {
            const input = t.input as { uri?: vscode.Uri } | undefined;
            return input?.uri?.fsPath.includes(`${path.sep}sunbeam-images${path.sep}`) === true;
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
