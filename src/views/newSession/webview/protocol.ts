/**
 * Messages between the New Session form (webview, #32) and the extension host. Shared by both sides, so it
 * holds types only.
 */

export type FieldName =
  | 'harness'
  | 'preset'
  | 'folder'
  | 'isolation'
  | 'branch'
  | 'source'
  | 'location'
  | 'title'
  | 'prompt';

export interface Choice {
  value: string;
  label: string;
  description?: string | undefined;
}

export interface FieldView {
  visible: boolean;
  value: string;
  /** Options of a select / radio group, or suggestions of a text field. */
  choices?: Choice[] | undefined;
  /** A line under the field (e.g. what a choice means). */
  hint?: string | undefined;
  error?: string | undefined;
}

export interface FormView {
  title: string;
  /** "New session from this one" (#33): the session that will be archived. */
  replaces?: string | undefined;
  fields: Record<FieldName, FieldView>;
  /** Creating: fields and buttons are disabled. */
  busy: boolean;
  /** An error that belongs to no field (starting the session failed). */
  formError?: string | undefined;
  /** Integration tests only: report what was rendered and accept `test*` messages. */
  testMode?: boolean | undefined;
}

/** What the form shows for one field (integration tests). */
export interface RenderedField {
  visible: boolean;
  value: string;
  error: string;
  choices: string[];
}

// ---------------- host → webview ----------------

export type HostMessage =
  | { type: 'view'; view: FormView }
  /** Test mode only: set a field like a user would (fires `change`). */
  | { type: 'testSet'; field: FieldName; value: string }
  /** Test mode only: press a button. */
  | { type: 'testClick'; action: 'create' | 'cancel' | 'browse' | 'manageHarnesses' };

// ---------------- webview → host ----------------

export type FormMessage =
  | { type: 'ready' }
  | { type: 'change'; field: FieldName; value: string }
  | { type: 'browse' }
  /** #160: open Manage Harnesses. */
  | { type: 'manageHarnesses' }
  | { type: 'create' }
  | { type: 'cancel' }
  /** Test mode only: what is on screen after a view. */
  | {
      type: 'rendered';
      fields: Record<FieldName, RenderedField>;
      replaces: string;
      busy: boolean;
      formError: string;
    };
