// Builds the extension bundle, the chat webview bundle, the test bundles and the mock ACP agent with esbuild.
import * as esbuild from 'esbuild';
import { cpSync, globSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

/** @type {esbuild.BuildOptions} */
const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
  external: ['vscode'],
  // The ACP SDK is ESM-only; esbuild converts it to CJS inside our bundle.
  mainFields: ['module', 'main'],
};

// Start from an empty dist/ so stale files (e.g. source maps from a dev build) never reach the VSIX.
rmSync('dist', { recursive: true, force: true });

const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js' },
  {
    // Chat webview UI: runs in the browser sandbox of a VS Code webview.
    ...common,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    external: [],
    entryPoints: ['src/chat/webview/main.ts'],
    outfile: 'dist/webview.js',
  },
];

if (!production) {
  rmSync('out', { recursive: true, force: true });
  const testEntries = [
    ...globSync('test/unit/**/*.test.ts'),
    ...globSync('test/integration/**/*.ts'),
  ];
  builds.push({
    ...common,
    entryPoints: testEntries,
    outdir: 'out/test',
    outbase: 'test',
    external: ['vscode', 'mocha'],
  });
  builds.push({
    ...common,
    entryPoints: ['test/mock-agent/mockAgent.ts'],
    outfile: 'out/test/mock-agent/mockAgent.js',
  });
}

function copyScenarios() {
  if (production) return;
  const dest = path.join('out', 'test', 'mock-agent', 'scenarios');
  mkdirSync(dest, { recursive: true });
  cpSync(path.join('test', 'mock-agent', 'scenarios'), dest, { recursive: true });
}

if (watch) {
  const contexts = await Promise.all(builds.map((b) => esbuild.context(b)));
  copyScenarios();
  await Promise.all(contexts.map((c) => c.watch()));
  console.log('[watch] build started');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
  copyScenarios();
}
