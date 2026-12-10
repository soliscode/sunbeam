import DOMPurify from 'dompurify';
import { h, icon } from './dom';
import { markdownToHtml } from './markdownHtml';
import { mermaidDiagram } from './mermaidLoader';

/** Dispatched on `document` when rendered Markdown changed after the fact (a Mermaid diagram arrived). */
export const MARKDOWN_CHANGED = 'sunbeam-markdown-changed';

/**
 * Agent Markdown → sanitized DOM. `markdownToHtml` renders HTML (highlighted code, MathML), DOMPurify
 * sanitizes it and returns a fragment, so no HTML string is ever assigned to the page. Remote images are
 * blocked by the CSP anyway. Mermaid fences are replaced by their diagram once it has rendered (#69).
 */
export function renderMarkdown(text: string, onCopy: (code: string) => void): HTMLElement {
  installMathCopy();
  const fragment = DOMPurify.sanitize(markdownToHtml(text), {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe'],
    FORBID_ATTR: ['style'],
  });
  const root = h('div', { class: 'markdown' });
  if (fragment) root.append(fragment);
  for (const pre of root.querySelectorAll('pre')) {
    const code = pre.textContent;
    pre.classList.add('code-block');
    pre.prepend(copyButton('Copy code', code, onCopy));
    if (pre.classList.contains('mermaid-source') && pre.dataset['closed'] === 'true') {
      mermaidDiagram(code, (diagram) => {
        if (!root.contains(pre)) return; // superseded by a newer render
        diagram.prepend(copyButton('Copy diagram source', code, onCopy));
        pre.replaceWith(diagram);
        document.dispatchEvent(new Event(MARKDOWN_CHANGED));
      });
    }
  }
  for (const math of root.querySelectorAll<HTMLElement>('.math-display')) {
    math.prepend(copyButton('Copy LaTeX', mathSource(math), onCopy));
  }
  return root;
}

function copyButton(title: string, text: string, onCopy: (code: string) => void): HTMLElement {
  const button = h(
    'button',
    { class: 'icon-button copy', title, 'aria-label': title },
    icon('copy'),
  );
  button.addEventListener('click', () => {
    onCopy(text);
  });
  return button;
}

/** A rendered math element's TeX with its delimiters. */
function mathSource(math: HTMLElement): string {
  const tex = math.dataset['tex'] ?? '';
  return math.classList.contains('math-display') ? `$$\n${tex}\n$$` : `$${tex}$`;
}

let mathCopyInstalled = false;

/** Copying a selection that contains rendered math puts the LaTeX source on the clipboard, not MathML text. */
function installMathCopy(): void {
  if (mathCopyInstalled) return;
  mathCopyInstalled = true;
  document.addEventListener('copy', (event) => {
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0 || !event.clipboardData) return;
    const parts: string[] = [];
    let hasMath = false;
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      // A selection inside one formula copies the whole formula's source.
      const start = range.startContainer.parentElement?.closest<HTMLElement>('.math');
      if (start?.contains(range.endContainer)) {
        parts.push(mathSource(start));
        hasMath = true;
        continue;
      }
      const contents = range.cloneContents();
      for (const math of contents.querySelectorAll<HTMLElement>('.math')) {
        math.replaceWith(mathSource(math));
        hasMath = true;
      }
      for (const button of contents.querySelectorAll('button')) button.remove();
      parts.push(contents.textContent);
    }
    if (!hasMath) return;
    event.clipboardData.setData('text/plain', parts.join('\n'));
    event.preventDefault();
  });
}
