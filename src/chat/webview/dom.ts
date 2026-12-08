/** Tiny DOM builder: text only goes in through `textContent`, never through HTML strings. */

type Child = Node | string | null | undefined | false;

export interface Attrs {
  class?: string | undefined;
  title?: string | undefined;
  [attr: string]: string | boolean | undefined;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (name === 'class') el.className = String(value);
    else el.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

/** A codicon (`loading~spin` adds the spin modifier). */
export function icon(id: string, extra = ''): HTMLElement {
  const [name, modifier] = id.split('~');
  return h('span', {
    class:
      `codicon codicon-${name ?? id}${modifier ? ` codicon-modifier-${modifier}` : ''} ${extra}`.trim(),
    'aria-hidden': 'true',
  });
}

/** CSS variable for a VS Code theme color id (`charts.blue` → `var(--vscode-charts-blue)`). */
export function themeColor(id: string): string {
  return `var(--vscode-${id.replace(/\./g, '-')})`;
}
