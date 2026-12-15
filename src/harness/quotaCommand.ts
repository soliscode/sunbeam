/**
 * #252: account quota from a command (a local CLI's own usage report), for agents whose ACP server does not report
 * it. Running the command and reading its output; `model/QuotaCommands.ts` decides when.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { type QuotaSnapshot } from '../acp/types';
import { errorDetail, type Logger } from '../util/logger';
import { parseAgyUsage } from './agyUsage';

/** The built-in parsers: `antigravity` reads `agy usage --json`. */
export type QuotaParserId = 'antigravity';

export interface QuotaCommand {
  /** Absolute path of the executable (the detected local CLI). */
  command: string;
  args: readonly string[];
  parser: QuotaParserId;
}

/** How long a quota command may run (`agy usage` takes about 1.5 s). */
const QUOTA_COMMAND_TIMEOUT_MS = 15_000;
/** Output larger than this is not a quota report. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

const PARSERS: Readonly<
  Record<
    QuotaParserId,
    (output: string, logger: Pick<Logger, 'warn' | 'debug'>, now: number) => QuotaSnapshot
  >
> = { antigravity: parseAgyUsage };

/** The command's output as a quota snapshot. Never throws (see the parser). */
export function parseQuotaOutput(
  cmd: QuotaCommand,
  output: string,
  logger: Pick<Logger, 'warn' | 'debug'>,
  now = Date.now(),
): QuotaSnapshot {
  return PARSERS[cmd.parser](output, logger, now);
}

/**
 * Runs the command (no shell, in the home directory, the extension host's environment) and resolves with its
 * standard output. Rejects when it cannot start, exits non-zero or runs past the timeout; the message carries a
 * short, redacted reason from its standard error.
 */
export function runQuotaCommand(
  cmd: QuotaCommand,
  timeoutMs = QUOTA_COMMAND_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd.command,
      [...cmd.args],
      {
        cwd: os.homedir(),
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(stdout);
          return;
        }
        // Node sets `code` to the exit code (a number) or a spawn error (`ENOENT`), and `killed` on the timeout.
        const { killed, code } = err as { killed?: boolean; code?: unknown };
        const reason = killed
          ? `timed out after ${String(Math.round(timeoutMs / 1000))} s`
          : typeof code === 'number'
            ? `exited with code ${String(code)}`
            : typeof code === 'string'
              ? code
              : err.message;
        const detail = errorDetail(stderr);
        reject(new Error(detail ? `${reason}: ${detail}` : reason));
      },
    );
  });
}
