/** Messages between the prompt editor panel (#97) and the extension host (types only, shared by both sides). */

export type PromptFormatId = 'markdown' | 'plaintext';

export const PROMPT_FORMATS: readonly { id: PromptFormatId; label: string }[] = [
  { id: 'plaintext', label: 'Plain text' },
  { id: 'markdown', label: 'Markdown' },
];

export function isPromptFormat(v: unknown): v is PromptFormatId {
  return v === 'markdown' || v === 'plaintext';
}

/** Whether Send works now, and why not. */
export interface PromptEditorStatus {
  title: string;
  canSend: boolean;
  /** Steer is offered (#84): a turn runs and the agent can take input into it. */
  canSteer?: boolean | undefined;
  /** Why Send is disabled (disconnected, reconnecting, read-only, gone). */
  disabledReason?: string | undefined;
}

/** The webview state kept across hiding and window reloads (`vscode.setState`). */
export interface PromptEditorState {
  sessionId: string;
  text: string;
  format: PromptFormatId;
}

export type PromptHostMessage =
  /** The text to edit (a new panel, or one restored after a reload) and its format. */
  | {
      type: 'init';
      sessionId: string;
      text: string;
      format: PromptFormatId;
      status: PromptEditorStatus;
      testMode: boolean;
    }
  | { type: 'status'; status: PromptEditorStatus }
  /** Dictation (#89): insert the dictated text at the cursor. */
  | { type: 'insertText'; text: string }
  /** Dictation (#89): the mic button's state. */
  | { type: 'dictation'; active: boolean }
  /** Test mode only: click an element, or set the text and the selection. */
  | { type: 'testClick'; seq: number; selector: string }
  | { type: 'testSetText'; seq: number; text: string; from: number; to: number }
  | { type: 'testKey'; seq: number; key: string; mod: boolean }
  | { type: 'testFormat'; seq: number; format: PromptFormatId };

export type PromptWebviewMessage =
  | { type: 'ready' }
  /** `steer`: into the running turn (#84) instead of sending or queueing. */
  | { type: 'send'; text: string; steer?: boolean | undefined }
  | { type: 'cancel' }
  /** The mic button (#89): start dictating, or insert when dictation runs. */
  | { type: 'dictate' }
  | { type: 'setFormat'; format: PromptFormatId }
  | { type: 'testAck'; seq: number }
  | ({ type: 'rendered' } & RenderedPromptEditor);

/** What the panel shows (test mode). */
export interface RenderedPromptEditor {
  text: string;
  selection: { from: number; to: number };
  format: PromptFormatId;
  /** Toolbar buttons in order, with whether they are shown. */
  toolbar: { action: string; title: string; hidden: boolean; pressed: boolean }[];
  /** The preview is shown instead of the editor, and its text. */
  preview: boolean;
  previewText: string;
  /** CodeMirror's own styles applied (they are added at run time, so the CSP must allow them). */
  editorStyled: boolean;
  /** Markdown syntax is highlighted (some text has a highlighting class). */
  highlighted: boolean;
  send: { disabled: boolean; title: string };
  /** The Steer button (#84), when shown; `leftOfSend`: directly left of Send. */
  steer?: { disabled: boolean; title: string; icon: string; leftOfSend: boolean } | undefined;
  reason: string;
  /** The editor fills the space between the toolbar and the bottom bar. */
  bottomBarAtBottom: boolean;
  /** Buttons without a hover tooltip (#108); should be empty. */
  untitledButtons: string[];
}
