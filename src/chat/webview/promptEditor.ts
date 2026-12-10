/**
 * Prompt editor panel (#97): a CodeMirror 6 editor for a session's prompt, in Plain text or Markdown, with a
 * Markdown toolbar, a preview and Send / Cancel at the bottom. Runs in the browser sandbox; the host sends the
 * text and the session's status, and does the sending.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import './promptEditor.css';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  undo,
} from '@codemirror/commands';
import {
  deleteMarkupBackward,
  insertNewlineContinueMarkup,
  markdownLanguage,
} from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, Prec } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  keymap,
  placeholder as placeholderText,
  type KeyBinding,
} from '@codemirror/view';
import { tagHighlighter, tags } from '@lezer/highlight';
import { h, icon, steeringWheelIcon, untitledButtons } from './dom';
import { type MarkdownAction, markdownEdit } from './markdownEdits';
import { renderMarkdown } from './markdown';
import {
  isPromptFormat,
  PROMPT_FORMATS,
  type PromptEditorState,
  type PromptEditorStatus,
  type PromptFormatId,
  type PromptHostMessage,
  type PromptWebviewMessage,
  type RenderedPromptEditor,
} from './promptEditorProtocol';

interface VsCodeApi {
  postMessage(message: PromptWebviewMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: PromptWebviewMessage) => {
  vscode.postMessage(message);
};

const IS_MAC = navigator.userAgent.includes('Mac');
const MOD = IS_MAC ? 'Cmd' : 'Ctrl';

let sessionId = '';
let format: PromptFormatId = 'markdown';
let status: PromptEditorStatus = { title: '', canSend: false };
let testMode = false;
let previewOn = false;

// ---------------- editor ----------------

/** Markdown tokens get `md-*` classes; `promptEditor.css` colors them with the theme's own variables. */
const markdownClasses = tagHighlighter([
  { tag: tags.heading, class: 'md-heading' },
  { tag: tags.strong, class: 'md-strong' },
  { tag: tags.emphasis, class: 'md-emphasis' },
  { tag: tags.strikethrough, class: 'md-strike' },
  { tag: tags.link, class: 'md-link' },
  { tag: tags.url, class: 'md-url' },
  { tag: tags.monospace, class: 'md-code' },
  { tag: tags.quote, class: 'md-quote' },
  { tag: [tags.processingInstruction, tags.contentSeparator, tags.list], class: 'md-mark' },
]);

const theme = EditorView.theme({
  '&': {
    height: '100%',
    color: 'var(--vscode-editor-foreground)',
    backgroundColor: 'var(--vscode-editor-background)',
    fontFamily: 'var(--vscode-editor-font-family)',
    fontSize: 'var(--vscode-editor-font-size)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.5' },
  '.cm-content': { padding: '8px 12px', caretColor: 'var(--vscode-editorCursor-foreground)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--vscode-editorCursor-foreground)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--vscode-editor-selectionBackground) !important',
  },
  '.cm-placeholder': {
    color: 'var(--vscode-editor-placeholder-foreground, var(--vscode-descriptionForeground))',
  },
});

const language = new Compartment();

function languageFor(f: PromptFormatId) {
  return f === 'markdown'
    ? [
        // The language alone, not `markdown()`: that adds HTML, CSS and JavaScript parsers for embedded code.
        markdownLanguage,
        syntaxHighlighting(markdownClasses),
        // Enter continues lists and quotes; Backspace removes their markup.
        Prec.high(
          keymap.of([
            { key: 'Enter', run: insertNewlineContinueMarkup },
            { key: 'Backspace', run: deleteMarkupBackward },
          ]),
        ),
      ]
    : [];
}

/** Applies a toolbar action to the main selection (Markdown only, not in the preview). */
function runAction(action: MarkdownAction): boolean {
  if (format !== 'markdown' || previewOn) return false;
  const { state } = view;
  const range = state.selection.main;
  const edit = markdownEdit(action, state.doc.toString(), range.from, range.to);
  view.dispatch({
    changes: { from: edit.from, to: edit.to, insert: edit.insert },
    selection: EditorSelection.single(edit.anchor, edit.head),
    userEvent: 'input.format',
  });
  view.focus();
  return true;
}

/**
 * Shortcuts handled here. VS Code also gets every key pressed in a webview; the extension's keybindings for this
 * panel (`activeWebviewPanelId == 'sunbeam.promptEditor'`) swallow these there, so Cmd+B does not also toggle the
 * side bar and Cmd+Z does not also run the workbench's undo.
 */
const shortcuts: KeyBinding[] = [
  {
    key: 'Mod-Enter',
    run: () => {
      send();
      return true;
    },
  },
  { key: 'Mod-b', run: () => runAction('bold') },
  { key: 'Mod-i', run: () => runAction('italic') },
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
  { key: 'Mod-y', run: redo, preventDefault: true },
];

const view = new EditorView({
  state: EditorState.create({
    doc: '',
    extensions: [
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      keymap.of([...shortcuts, indentWithTab, ...defaultKeymap, ...historyKeymap]),
      language.of(languageFor(format)),
      placeholderText('Write the prompt…'),
      EditorView.cspNonce.of(document.currentScript?.nonce ?? ''),
      theme,
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          saveState();
          scheduleReport();
        } else if (u.selectionSet) scheduleReport();
      }),
    ],
  }),
});
view.contentDOM.setAttribute('aria-label', 'Prompt');

// ---------------- layout ----------------

function iconButton(id: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = h('button', { class: 'icon-button', title, 'aria-label': title }, icon(id));
  b.addEventListener('click', onClick);
  return b;
}

const formatSelect = h(
  'select',
  { class: 'format', title: 'Format', 'aria-label': 'Format', 'data-action': 'format' },
  ...PROMPT_FORMATS.map((f) => h('option', { value: f.id }, f.label)),
);
formatSelect.addEventListener('change', () => {
  const value = formatSelect.value;
  if (isPromptFormat(value)) setFormat(value, true);
});

interface ToolbarButton {
  action: MarkdownAction | 'preview' | 'dictate';
  button: HTMLButtonElement;
}

const MARKDOWN_BUTTONS: { action: MarkdownAction; icon: string; title: string }[] = [
  { action: 'bold', icon: 'bold', title: `Bold (${MOD}+B)` },
  { action: 'italic', icon: 'italic', title: `Italic (${MOD}+I)` },
  { action: 'heading', icon: 'symbol-text', title: 'Heading' },
  { action: 'bulletList', icon: 'list-unordered', title: 'Bulleted list' },
  { action: 'numberedList', icon: 'list-ordered', title: 'Numbered list' },
  { action: 'code', icon: 'code', title: 'Code' },
  { action: 'link', icon: 'link', title: 'Link' },
  { action: 'quote', icon: 'quote', title: 'Quote' },
];

const toolbarButtons: ToolbarButton[] = MARKDOWN_BUTTONS.map((b) => {
  const button = iconButton(b.icon, b.title, () => {
    runAction(b.action);
  });
  button.dataset['action'] = b.action;
  return { action: b.action, button };
});
const previewButton = iconButton('open-preview', 'Preview', () => {
  setPreview(!previewOn);
});
previewButton.dataset['action'] = 'preview';
toolbarButtons.push({ action: 'preview', button: previewButton });
/** Dictation (#89): VS Code's Editor Dictation types into a scratch editor; Insert puts it at the cursor here. */
const DICTATE_TITLE =
  "Dictate with VS Code's Editor Dictation (audio goes wherever VS Code's dictation sends it)";
const dictateButton = iconButton('mic', DICTATE_TITLE, () => {
  post({ type: 'dictate' });
});
dictateButton.dataset['action'] = 'dictate';
toolbarButtons.push({ action: 'dictate', button: dictateButton });

const markdownTools = h(
  'div',
  { class: 'markdown-tools', role: 'group', 'aria-label': 'Markdown' },
  ...toolbarButtons
    .filter((b) => b.action !== 'preview' && b.action !== 'dictate')
    .map((b) => b.button),
);
const toolbar = h(
  'div',
  { class: 'toolbar', role: 'toolbar', 'aria-label': 'Prompt editor' },
  formatSelect,
  markdownTools,
  h('span', { class: 'spacer' }),
  dictateButton,
  previewButton,
);

const editorHost = h('div', { class: 'editor' });
editorHost.append(view.dom);
const preview = h('div', {
  class: 'preview',
  hidden: true,
  tabindex: '0',
  'aria-label': 'Preview',
});

const reason = h('span', { class: 'reason muted' });
const cancelButton = h('button', { class: 'button secondary', 'data-action': 'cancel' }, 'Cancel');
cancelButton.title = 'Close without sending (the composer keeps its text)';
cancelButton.addEventListener('click', () => {
  post({ type: 'cancel' });
});
const sendButton = h(
  'button',
  { class: 'button primary send', 'data-action': 'send' },
  icon('send'),
  ' Send',
);
sendButton.addEventListener('click', () => {
  send();
});
/** Sends the prompt into the running turn (#84); shown while a turn runs and the agent can steer. */
const steerButton = h(
  'button',
  { class: 'icon-button steer', 'data-action': 'steer', 'aria-label': 'Steer', hidden: true },
  // Icon only (#101), like the chat's Steer button.
  steeringWheelIcon(),
);
steerButton.addEventListener('click', () => {
  send(true);
});
const bottomBar = h(
  'footer',
  { class: 'bottom-bar' },
  reason,
  h('span', { class: 'spacer' }),
  cancelButton,
  steerButton,
  sendButton,
);

document.body.append(toolbar, editorHost, preview, bottomBar);

// ---------------- behavior ----------------

/** Send (queued while a turn runs) or, with `steer`, into the running turn (#84). */
function send(steer = false): void {
  const text = view.state.doc.toString();
  if (!status.canSend || !text.trim()) return;
  if (steer && !status.canSteer) return;
  post({ type: 'send', text, ...(steer ? { steer: true } : {}) });
}

function setFormat(next: PromptFormatId, byUser: boolean): void {
  format = next;
  formatSelect.value = next;
  view.dispatch({ effects: language.reconfigure(languageFor(next)) });
  const md = next === 'markdown';
  markdownTools.hidden = !md;
  previewButton.hidden = !md;
  if (!md) setPreview(false);
  if (byUser) post({ type: 'setFormat', format: next });
  saveState();
  scheduleReport();
}

function setPreview(on: boolean): void {
  previewOn = on && format === 'markdown';
  previewButton.setAttribute('aria-pressed', String(previewOn));
  previewButton.classList.toggle('pressed', previewOn);
  previewButton.title = previewOn ? 'Back to editing' : 'Preview';
  for (const b of toolbarButtons) if (b.action !== 'preview') b.button.disabled = previewOn;
  editorHost.hidden = previewOn;
  preview.hidden = !previewOn;
  if (previewOn) {
    preview.replaceChildren(
      renderMarkdown(view.state.doc.toString(), (code) => {
        void navigator.clipboard.writeText(code).catch(() => undefined);
      }),
    );
    preview.focus();
  } else view.focus();
  scheduleReport();
}

function renderStatus(): void {
  sendButton.disabled = !status.canSend;
  sendButton.title = status.canSend
    ? `Send to ${status.title} (${MOD}+Enter)`
    : (status.disabledReason ?? 'Cannot send');
  steerButton.hidden = status.canSteer !== true;
  steerButton.disabled = !status.canSend;
  steerButton.title = `Steer ${status.title}: send into the running turn now, without stopping it`;
  reason.textContent = status.disabledReason ?? '';
  reason.hidden = !status.disabledReason;
  scheduleReport();
}

function saveState(): void {
  if (!sessionId) return;
  const state: PromptEditorState = { sessionId, text: view.state.doc.toString(), format };
  vscode.setState(state);
}

// Links in the preview are not followed (the CSP blocks navigation anyway).
preview.addEventListener('click', (e) => {
  if ((e.target as Element | null)?.closest('a')) e.preventDefault();
});

// ---------------- test mode ----------------

let reportTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleReport(): void {
  if (!testMode || reportTimer) return;
  reportTimer = setTimeout(() => {
    reportTimer = undefined;
    report();
  }, 20);
}

function report(): void {
  const main = view.state.selection.main;
  const editorBox = editorHost.getBoundingClientRect();
  const barBox = bottomBar.getBoundingClientRect();
  const rendered: RenderedPromptEditor = {
    text: view.state.doc.toString(),
    selection: { from: main.from, to: main.to },
    format,
    toolbar: toolbarButtons.map((b) => ({
      action: b.action,
      title: b.button.title,
      hidden:
        b.button.hidden === true ||
        (markdownTools.contains(b.button) && markdownTools.hidden === true),
      pressed: b.button.getAttribute('aria-pressed') === 'true',
    })),
    preview: previewOn,
    previewText: previewOn ? preview.textContent : '',
    editorStyled: getComputedStyle(view.dom).display === 'flex',
    highlighted: view.contentDOM.querySelector('[class*="md-"]') !== null,
    send: { disabled: sendButton.disabled, title: sendButton.title },
    steer: steerButton.hidden
      ? undefined
      : {
          disabled: steerButton.disabled,
          title: steerButton.title,
          icon: steerButton.querySelector('svg[data-icon]')?.getAttribute('data-icon') ?? '',
          leftOfSend: steerButton.nextElementSibling === sendButton,
        },
    reason: reason.textContent,
    bottomBarAtBottom:
      Math.abs(barBox.bottom - window.innerHeight) <= 1 &&
      (previewOn || editorBox.bottom <= barBox.top + 1),
    untitledButtons: untitledButtons(document),
  };
  post({ type: 'rendered', ...rendered });
}

// ---------------- messages ----------------

function loadText(text: string): void {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: EditorSelection.cursor(text.length),
  });
}

window.addEventListener('message', (event: MessageEvent<PromptHostMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'init': {
      testMode = msg.testMode;
      sessionId = msg.sessionId;
      // After a reload the webview's own state is newer than what the host had.
      const saved = vscode.getState() as Partial<PromptEditorState> | undefined;
      const restored = saved?.sessionId === msg.sessionId ? saved : undefined;
      loadText(typeof restored?.text === 'string' ? restored.text : msg.text);
      setFormat(isPromptFormat(restored?.format) ? restored.format : msg.format, false);
      status = msg.status;
      renderStatus();
      view.focus();
      return;
    }
    case 'status':
      status = msg.status;
      renderStatus();
      return;
    case 'insertText': {
      // Dictated text (#89) at the cursor, with a space before it when it would run into a word.
      const main = view.state.selection.main;
      const before = view.state.sliceDoc(Math.max(0, main.from - 1), main.from);
      const text = before && !/\s/.test(before) ? ` ${msg.text}` : msg.text;
      view.dispatch({
        changes: { from: main.from, to: main.to, insert: text },
        selection: EditorSelection.cursor(main.from + text.length),
      });
      view.focus();
      saveState();
      scheduleReport();
      return;
    }
    case 'dictation': {
      dictateButton.classList.toggle('pressed', msg.active);
      dictateButton.setAttribute('aria-pressed', String(msg.active));
      dictateButton.replaceChildren(icon(msg.active ? 'mic-filled' : 'mic'));
      const title = msg.active ? 'Insert the dictated text' : DICTATE_TITLE;
      dictateButton.title = title;
      dictateButton.setAttribute('aria-label', title);
      scheduleReport();
      return;
    }
    case 'testClick':
      if (!testMode) return;
      document.querySelector<HTMLElement>(msg.selector)?.click();
      post({ type: 'testAck', seq: msg.seq });
      scheduleReport();
      return;
    case 'testSetText':
      if (!testMode) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: msg.text },
        selection: EditorSelection.single(msg.from, msg.to),
      });
      post({ type: 'testAck', seq: msg.seq });
      scheduleReport();
      return;
    case 'testFormat':
      if (!testMode) return;
      formatSelect.value = msg.format;
      formatSelect.dispatchEvent(new Event('change'));
      post({ type: 'testAck', seq: msg.seq });
      return;
    case 'testKey': {
      if (!testMode) return;
      view.focus();
      const init: KeyboardEventInit = {
        key: msg.key,
        bubbles: true,
        cancelable: true,
        ...(IS_MAC ? { metaKey: msg.mod } : { ctrlKey: msg.mod }),
      };
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', init));
      post({ type: 'testAck', seq: msg.seq });
      scheduleReport();
      return;
    }
  }
});

post({ type: 'ready' });
