import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { h, icon } from './dom';

/**
 * Agent Markdown → sanitized DOM. `marked` renders HTML, DOMPurify sanitizes it and returns a fragment, so
 * no HTML string is ever assigned to the page. Remote images are blocked by the CSP anyway.
 */
export function renderMarkdown(text: string, onCopy: (code: string) => void): HTMLElement {
  const html = marked.parse(text, { async: false, gfm: true, breaks: true });
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe'],
    FORBID_ATTR: ['style'],
  });
  const root = h('div', { class: 'markdown' });
  if (fragment) root.append(fragment);
  for (const pre of root.querySelectorAll('pre')) {
    const code = pre.textContent;
    const copy = h(
      'button',
      { class: 'icon-button copy', title: 'Copy code', 'aria-label': 'Copy code' },
      icon('copy'),
    );
    copy.addEventListener('click', () => {
      onCopy(code);
    });
    pre.classList.add('code-block');
    pre.prepend(copy);
  }
  return root;
}
