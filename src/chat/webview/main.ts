/**
 * Chat webview (overview §6.3): renders one session's transcript from host snapshots and updates, and sends
 * user intents back. Runs in the browser sandbox; all actions go through `postMessage` to the host.
 */
import '@vscode/codicons/dist/codicon.css';
import './chat.css';
import { h, icon } from './dom';
import {
  type AttachmentView,
  type ChatItem,
  type ChatView,
  type HostMessage,
  type WebviewMessage,
} from './protocol';
import { renderItem, statusPill, type RenderContext } from './render';

interface VsCodeApi {
  postMessage(message: WebviewMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();
const post = (message: WebviewMessage) => {
  vscode.postMessage(message);
};

const ctx: RenderContext = { post, open: new Map() };

// ---------------- layout ----------------

const header = h('header', { class: 'header' });
const banner = h('div', { class: 'banner', hidden: true });
const list = h('main', { class: 'items', role: 'log', 'aria-live': 'polite' });
const empty = h('div', { class: 'empty muted' }, 'No messages yet.');
const composer = h('footer', { class: 'composer' });
document.body.append(header, banner, list, composer);
list.append(empty);

let view: ChatView | undefined;
const elements = new Map<string, HTMLElement>();
let order: string[] = [];

function nearBottom(): boolean {
  return list.scrollHeight - list.scrollTop - list.clientHeight < 80;
}

function iconButton(id: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = h('button', { class: 'icon-button', title, 'aria-label': title }, icon(id));
  b.addEventListener('click', onClick);
  return b;
}

function renderHeader(v: ChatView): void {
  const hd = v.header;
  const usage = hd.usage
    ? (() => {
        const bar = h('span', { class: 'usage-bar', title: hd.usage.text });
        const fill = h('span', { class: 'usage-fill' });
        fill.style.width = `${Math.min(100, hd.usage.size > 0 ? (hd.usage.used / hd.usage.size) * 100 : 0)}%`;
        bar.append(fill);
        return h('span', { class: 'usage' }, bar, h('span', { class: 'muted' }, hd.usage.text));
      })()
    : null;
  const actions = h('div', { class: 'actions' });
  if (hd.canCancel)
    actions.append(
      iconButton('debug-stop', 'Cancel', () => {
        post({ type: 'cancel' });
      }),
    );
  actions.append(
    iconButton('info', 'Show in Session Info', () => {
      post({ type: 'openInfo' });
    }),
    iconButton('output', 'Open Protocol Log', () => {
      post({ type: 'openLog' });
    }),
  );
  header.replaceChildren(
    h(
      'div',
      { class: 'title-row' },
      h('span', { class: 'title' }, hd.title),
      statusPill(hd.statusIcon, hd.statusColor, hd.statusLabel),
      actions,
    ),
    h('div', { class: 'subtitle muted' }, hd.subtitle, usage ? ' ' : '', usage),
  );
  header.querySelector('.pill')?.setAttribute('data-state', hd.statusLabel);
  if (hd.subagentOf) {
    const parent = h('a', { href: '#', class: 'link' }, 'Open parent chat');
    parent.addEventListener('click', (e) => {
      e.preventDefault();
      post({ type: 'openParent' });
    });
    banner.replaceChildren(
      icon('lock'),
      ` Subagent of ${hd.subagentOf.parentTitle} — read-only · `,
      parent,
    );
    banner.className = 'banner';
    banner.hidden = false;
  } else if (hd.connection) {
    const c = hd.connection;
    const children: (Node | string)[] = [
      icon(c.busy ? 'sync~spin' : 'debug-disconnect'),
      ` ${c.message}`,
    ];
    if (c.canReconnect) {
      const reconnect = h(
        'a',
        { href: '#', class: 'link', 'data-action': 'reconnect' },
        'Reconnect',
      );
      reconnect.addEventListener('click', (e) => {
        e.preventDefault();
        post({ type: 'reconnect' });
      });
      children.push(' ', reconnect);
    }
    if (!c.busy) {
      const log = h('a', { href: '#', class: 'link' }, 'Protocol log');
      log.addEventListener('click', (e) => {
        e.preventDefault();
        post({ type: 'openLog' });
      });
      children.push(' · ', log);
    }
    banner.replaceChildren(...children);
    banner.className = 'banner banner-warning';
    banner.hidden = false;
  } else banner.hidden = true;
}

// ---------------- items ----------------

function upsertItems(items: ChatItem[]): void {
  for (const item of items) {
    const el = renderItem(ctx, item);
    const old = elements.get(item.id);
    if (old) old.replaceWith(el);
    elements.set(item.id, el);
  }
}

function applyOrder(ids: string[]): void {
  const keep = new Set(ids);
  for (const [id, el] of elements) {
    if (!keep.has(id)) {
      el.remove();
      elements.delete(id);
    }
  }
  // Append in order; elements already in place are moved only when out of order.
  let previous: Element | null = null;
  for (const id of ids) {
    const el = elements.get(id);
    if (!el) continue;
    const expected: Element | null = previous
      ? previous.nextElementSibling
      : list.firstElementChild;
    if (expected !== el) {
      if (previous) previous.after(el);
      else list.prepend(el);
    }
    previous = el;
  }
  order = ids;
  empty.hidden = ids.length > 0;
  if (!empty.isConnected) list.append(empty);
}

// ---------------- composer ----------------

const input = h('textarea', {
  class: 'input',
  rows: '1',
  placeholder:
    'Message the agent — Enter to send, Shift+Enter for a new line, / for commands, @ to attach a file',
  'aria-label': 'Message',
});
const sendButton = h(
  'button',
  { class: 'button primary send', title: 'Send (Enter)' },
  icon('send'),
);
const cancelButton = h(
  'button',
  { class: 'button secondary', title: 'Cancel the turn' },
  icon('debug-stop'),
  ' Cancel',
);
const attachButton = iconButton('mention', 'Attach a file (@)', () => {
  post({ type: 'mentionFile' });
});
const chips = h('div', { class: 'attachments' });
const reason = h('div', { class: 'reason muted' });
const suggestions = h('ul', { class: 'suggestions', role: 'listbox', hidden: true });
let attachments: AttachmentView[] = [];
let suggestionIndex = 0;
let suggestionItems: { name: string; description: string; hint?: string | undefined }[] = [];

composer.append(
  suggestions,
  chips,
  h('div', { class: 'input-row' }, attachButton, input, sendButton, cancelButton),
  reason,
);

function renderChips(): void {
  chips.replaceChildren(
    ...attachments.map((a) => {
      const remove = iconButton('close', `Remove ${a.label}`, () => {
        post({ type: 'removeAttachment', id: a.id });
      });
      return h('span', { class: 'chip' }, icon('file'), ` ${a.label} `, remove);
    }),
  );
}

function autosize(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
}

function send(): void {
  if (!view?.composer.enabled) return;
  const text = input.value;
  if (!text.trim() && attachments.length === 0) return;
  post({ type: 'send', text, attachmentIds: attachments.map((a) => a.id) });
  input.value = '';
  autosize();
  hideSuggestions();
}

function hideSuggestions(): void {
  suggestions.hidden = true;
  suggestionItems = [];
}

function updateSuggestions(): void {
  const commands = view?.composer.commands ?? [];
  const match = /^\/(\S*)$/.exec(input.value);
  if (!match || commands.length === 0) {
    hideSuggestions();
    return;
  }
  const prefix = (match[1] ?? '').toLowerCase();
  suggestionItems = commands.filter((c) => c.name.toLowerCase().startsWith(prefix));
  if (suggestionItems.length === 0) {
    hideSuggestions();
    return;
  }
  suggestionIndex = Math.min(suggestionIndex, suggestionItems.length - 1);
  suggestions.replaceChildren(
    ...suggestionItems.map((c, i) => {
      const li = h(
        'li',
        {
          role: 'option',
          class: i === suggestionIndex ? 'selected' : '',
          'aria-selected': i === suggestionIndex ? 'true' : 'false',
        },
        h('span', { class: 'mono' }, `/${c.name}`),
        ' ',
        h('span', { class: 'muted' }, c.description),
        c.hint ? h('span', { class: 'muted' }, ` — ${c.hint}`) : null,
      );
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        acceptSuggestion(i);
      });
      return li;
    }),
  );
  suggestions.hidden = false;
}

function acceptSuggestion(i: number): void {
  const c = suggestionItems[i];
  if (!c) return;
  input.value = `/${c.name} `;
  hideSuggestions();
  input.focus();
}

input.addEventListener('keydown', (e) => {
  if (!suggestions.hidden) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = suggestionItems.length;
      suggestionIndex = (suggestionIndex + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      updateSuggestions();
      return;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      acceptSuggestion(suggestionIndex);
      return;
    }
    if (e.key === 'Escape') {
      hideSuggestions();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});

input.addEventListener('input', (e) => {
  autosize();
  // `@` typed at the start of a word opens the file picker.
  const ev = e;
  if (ev.data === '@') {
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos - 1);
    if (before === '' || /\s$/.test(before)) {
      input.value = before + input.value.slice(pos);
      input.setSelectionRange(before.length, before.length);
      post({ type: 'mentionFile' });
    }
  }
  suggestionIndex = 0;
  updateSuggestions();
});
sendButton.addEventListener('click', send);
cancelButton.addEventListener('click', () => {
  post({ type: 'cancel' });
});

function renderComposer(v: ChatView): void {
  const c = v.composer;
  composer.hidden = !c.visible;
  input.disabled = !c.enabled;
  sendButton.disabled = !c.enabled;
  attachButton.disabled = !c.enabled;
  cancelButton.hidden = !(c.running && v.header.canCancel);
  sendButton.hidden = !cancelButton.hidden;
  reason.textContent = c.disabledReason ?? '';
  reason.hidden = !c.disabledReason;
}

// ---------------- messages ----------------

function scrollToItem(itemId: string): void {
  const el =
    elements.get(itemId) ??
    document.querySelector(`[data-key="${CSS.escape(itemId)}"]`)?.closest('.item');
  if (!(el instanceof HTMLElement)) return;
  el.scrollIntoView({ block: 'center' });
  el.classList.add('highlight');
  setTimeout(() => {
    el.classList.remove('highlight');
  }, 1500);
}

/** Test mode: tell the host what is on screen. */
function reportRendered(): void {
  if (!view?.testMode) return;
  post({
    type: 'rendered',
    items: order.flatMap((id) => {
      const el = elements.get(id);
      return el
        ? [
            {
              id,
              kind: el.dataset['kind'] ?? '',
              status: el.dataset['status'],
              text: el.textContent.slice(0, 2000),
            },
          ]
        : [];
    }),
    title: header.querySelector('.title')?.textContent ?? '',
    composerVisible: !composer.hidden,
    composerEnabled: !input.disabled,
    banner: banner.hidden ? '' : banner.textContent,
  });
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const msg = event.data;
  const stick = nearBottom();
  switch (msg.type) {
    case 'testClick': {
      if (!view?.testMode) return;
      const target = document.querySelector(msg.selector);
      if (!(target instanceof HTMLElement)) return; // not rendered yet: the host re-sends it
      target.click();
      post({ type: 'testAck', seq: msg.seq });
      return;
    }
    case 'testInput':
      if (!view?.testMode) return;
      input.value = msg.text;
      input.dispatchEvent(new Event('input'));
      post({ type: 'testAck', seq: msg.seq });
      return;
    case 'snapshot':
      view = msg.view;
      vscode.setState({ sessionId: msg.view.sessionId });
      for (const el of elements.values()) el.remove();
      elements.clear();
      upsertItems(msg.items);
      applyOrder(msg.items.map((i) => i.id));
      renderHeader(msg.view);
      renderComposer(msg.view);
      list.scrollTop = list.scrollHeight;
      reportRendered();
      return;
    case 'update':
      view = msg.view;
      upsertItems(msg.items);
      applyOrder(msg.order ?? order);
      renderHeader(msg.view);
      renderComposer(msg.view);
      if (stick) list.scrollTop = list.scrollHeight;
      reportRendered();
      return;
    case 'attachments':
      attachments = msg.attachments;
      renderChips();
      input.focus();
      return;
    case 'scrollTo':
      scrollToItem(msg.itemId);
      return;
    case 'gone':
      header.replaceChildren(h('div', { class: 'title' }, msg.reason));
      composer.hidden = true;
      return;
  }
});

// Links inside rendered Markdown: only the host may open them (http/https only).
document.addEventListener('click', (e) => {
  const a = (e.target as Element | null)?.closest('a');
  if (!a || a.classList.contains('link')) return;
  e.preventDefault();
  const href = a.getAttribute('href');
  if (href) post({ type: 'openLink', href });
});

post({ type: 'ready' });
