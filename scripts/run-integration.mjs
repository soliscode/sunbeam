// Runs the integration tests inside a real VS Code (Extension Development Host) via @vscode/test-electron.
import { runTests } from '@vscode/test-electron';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// A throwaway workspace folder; tests never touch the developer's real files.
const workspace = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'soliscode-it-')));
writeFileSync(path.join(workspace, 'a.txt'), 'line1\nline2\nline3\n');
const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'soliscode-it-user-'));

try {
  await runTests({
    version: process.env.VSCODE_TEST_VERSION ?? 'stable',
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'out', 'test', 'integration', 'index.js'),
    extensionTestsEnv: Object.fromEntries(
      // SOLISCODE_REAL_AGENT=1 enables the opt-in real-agent suite (`npm run test:real-agent`, #53).
      ['MOCHA_GREP', 'SOLISCODE_REAL_AGENT']
        .filter((k) => process.env[k])
        .map((k) => [k, process.env[k]]),
    ),
    launchArgs: [
      workspace,
      '--disable-extensions',
      '--disable-workspace-trust',
      `--user-data-dir=${userDataDir}`,
    ],
  });
} catch (err) {
  console.error('Integration tests failed:', err);
  process.exit(1);
}
