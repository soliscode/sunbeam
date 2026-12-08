/**
 * Chat webview entry point (browser sandbox). Placeholder until phase 6 builds the chat UI; it exists so
 * the webview tsconfig, lint rules (no-unsanitized), architecture rules and bundle budget are in force
 * from the start. Not loaded by the extension yet.
 */

/** Messages the webview will exchange with the extension host (phase 6). */
export interface WebviewReady {
  type: 'ready';
}

const vscodeApi = (
  globalThis as { acquireVsCodeApi?: () => { postMessage(message: unknown): void } }
).acquireVsCodeApi?.();

const ready: WebviewReady = { type: 'ready' };
vscodeApi?.postMessage(ready);
