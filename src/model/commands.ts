const CLEAR_COMMAND = /^\/clear(?:\s|$)/;

/** Whether a prompt is the agent's `/clear` command, which drops the conversation before it (#38, #41). */
export function isClearCommand(text: string): boolean {
  return CLEAR_COMMAND.test(text.trim());
}
