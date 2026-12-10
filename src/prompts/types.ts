/**
 * Prompt Library (#131): named, reusable prompts sent to a session from the composer (`//`), the Review actions
 * and the Prompt Library view. Types only.
 */

/** Where a prompt comes from. */
type PromptSource = 'builtin' | 'user' | 'workspace';

/** A prompt as stored and edited: the default body and optional per-harness bodies. */
export interface PromptContent {
  name: string;
  /** Empty: the picker shows the start of the body instead. */
  description: string;
  /** The default implementation (Markdown). */
  body: string;
  /** Harness id → body used for sessions of that harness instead of `body`. */
  overrides: Record<string, string>;
}

/** A prompt in the effective library, as the UI and the actions see it. */
export interface LibraryPrompt extends PromptContent {
  /**
   * Stable id: a built-in's id (`review-branch`), `user:<random>` for the user's own prompts, `workspace:<file>`
   * for repository prompts.
   */
  id: string;
  source: PromptSource;
  /** Required prompts power Sunbeam features (the Review actions) and cannot be deleted. */
  required: boolean;
  /** The built-in this prompt is (edited or not) or replaces (a workspace prompt with its name). */
  builtinId?: string | undefined;
  /** A built-in the user has edited: shipped default text no longer applies. */
  edited: boolean;
  /** A workspace prompt: its file. */
  file?: string | undefined;
  /** A user-level prompt (built-in or own) hidden by a workspace prompt with the same name. */
  shadowedBy?: string | undefined;
}

/** A workspace prompt that is not used, and why (shown with a warning in the view). */
export interface IgnoredPrompt {
  name: string;
  file: string;
  reason: string;
}
