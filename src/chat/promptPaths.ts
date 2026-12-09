/** Paths of the prompt editor's documents (#94; pure). */

/** The virtual document scheme of the prompt editor. */
export const PROMPT_SCHEME = 'sunbeam-prompt';

/** A format the prompt editor can open. Markdown is the only one for now; more can be added here. */
export interface PromptFormat {
  id: string;
  label: string;
  /** The file extension, which picks the editor's language (and its Markdown support). */
  extension: string;
}

export const MARKDOWN: PromptFormat = { id: 'markdown', label: 'Markdown', extension: '.md' };

const MAX_TITLE = 60;
const UNSAFE = '/\\:*?"<>|';

/** The document's file name, shown as the tab title: "Prompt - <session title>.md". */
export function promptFileName(title: string, format: PromptFormat = MARKDOWN): string {
  // Characters that are not allowed in file names on some systems, and control characters.
  let clean = '';
  for (let i = 0; i < title.length; i++) {
    const code = title.charCodeAt(i);
    const c = title.charAt(i);
    clean += code < 0x20 || code === 0x7f || UNSAFE.includes(c) ? '-' : c;
  }
  clean = clean.replace(/-{2,}/g, '-').trim();
  if (clean.length > MAX_TITLE) clean = `${clean.slice(0, MAX_TITLE - 1).trimEnd()}…`;
  return `Prompt - ${clean || 'session'}${format.extension}`;
}

/** `/<session id>/<n>/<file name>`: `n` makes every opening a new document, so no stale copy is reused. */
export function promptPath(sessionId: string, seq: number, fileName: string): string {
  return `/${encodeURIComponent(sessionId)}/${seq}/${fileName}`;
}

/** The session a prompt document belongs to, from its path; undefined for any other path. */
export function sessionOfPromptPath(path: string): string | undefined {
  const match = /^\/([^/]+)\/\d+\/[^/]+$/.exec(path);
  if (!match?.[1]) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}
