/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// @ts-check
// Mutation testing with StrykerJS on the unit tests (#332). Stryker copies the repository into a sandbox, mutates src/,
// builds it with esbuild (the unit tests run on the bundles in out/test/unit) and runs Mocha once per mutant, only the
// tests that cover it. The floor is on the score of covered code (scripts/mutation-check.mjs), so code that only the
// integration tests reach is reported but does not fail the gate.
//
// Kept fast for the release gate: only the src/ files a unit test imports (worked out from the esbuild bundle graph,
// so the list follows the tests), no static mutants (each reruns every test), no string literal mutants (log text,
// labels, messages) and no mutants inside logging calls (scripts/stryker/ignoreLogging.mjs). The suites that start
// the mock agent (title has "mock agent") are left out: 150 tests that took 41 of the 50 s; the other 858 take 12 s.
// Code that only they reach counts as no coverage, outside the floor.
import * as esbuild from 'esbuild';
import { globSync } from 'node:fs';
import { coreAlias } from './apps/vscode/scripts/bundles.mjs';

/** The src/ files of the extension and the core that the unit test bundles include (type-only imports have no mutants either way). */
async function unitTestedSources() {
  const { metafile } = await esbuild.build({
    entryPoints: globSync('{apps/vscode,packages/core}/test/unit/**/*.test.ts'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode', 'mocha'],
    alias: coreAlias,
    outdir: 'out/stryker-graph',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  return Object.keys(metafile.inputs)
    .filter(
      (f) =>
        /^(apps\/vscode|packages\/core)\/src\//.test(f) &&
        f.endsWith('.ts') &&
        !f.endsWith('.d.ts') &&
        !f.startsWith('apps/vscode/src/git/vendor/'),
    )
    .sort();
}

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'npm',
  testRunner: 'mocha',
  mutate: await unitTestedSources(),
  ignoreStatic: true,
  mutator: { excludedMutations: ['StringLiteral'] },
  plugins: ['@stryker-mutator/*', './scripts/stryker/ignoreLogging.mjs'],
  ignorers: ['logging'],
  // Each sandbox runs the normal dev build (under a second): some unit tests use dist/mcpBridge.js and the mock agent.
  buildCommand: 'npm run build',
  mochaOptions: {
    spec: ['apps/vscode/out/test/unit/**/*.test.js', 'packages/core/out/test/unit/**/*.test.js'],
    ui: 'tdd',
    require: ['apps/vscode/out/test/support/openHandles.js'],
    // Mocha reads a string grep as a regular expression; it has no invert option here.
    grep: '^(?!.*mock agent)',
  },
  coverageAnalysis: 'perTest',
  // No incremental mode: the unit tests run on bundles that include src/, so any change invalidates every test result
  // (measured: a rerun reused only the mutants without coverage), and a full run takes about 3 min.
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  // Not needed by the unit tests, and large (.vscode-test alone holds several GB of VS Code downloads).
  ignorePatterns: [
    '.vscode-test',
    'out',
    'dist',
    'coverage',
    'reports',
    '*.vsix',
    'docs',
    'site',
    'skills',
  ],
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
