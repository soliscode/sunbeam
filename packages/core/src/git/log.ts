/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type GitCli } from './cli/gitCli';
import { type GitCommit } from './GitProvider';

/** The commits of `range` (`a..b`) in the repository at `root`, newest first, at most `max`. */
export async function logCommits(
  cli: GitCli,
  root: string,
  range: string,
  max: number,
): Promise<GitCommit[]> {
  const out = await cli.run(root, [
    // Signature checks would be printed between the commits.
    '-c',
    'log.showSignature=false',
    'log',
    '-z',
    `--max-count=${max}`,
    '--format=%H%n%aN%n%at%n%B',
    range,
    '--',
  ]);
  return out
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [sha = '', authorName = '', seconds = '', ...message] = entry.split('\n');
      return {
        sha,
        message: message.join('\n').trimEnd(),
        authorName,
        authorDate: new Date(Number(seconds) * 1000),
      };
    });
}
