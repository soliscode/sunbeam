/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Builds the core's unit tests and the mock ACP agent with esbuild, into out/test. The core itself has no build: the apps
// bundle its sources.
import * as esbuild from 'esbuild';
import { cpSync, globSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const shared = path.resolve(root, '..', '..', 'test');
const out = path.join(root, 'out', 'test');

/** @type {import('esbuild').BuildOptions} */
const common = {
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  logLevel: 'warning',
  external: ['mocha'],
  // By folder, not through the node_modules link, which leads out of a Stryker sandbox (#409).
  alias: { '@soliscode/sunbeam-core': path.join(root, 'src') },
  mainFields: ['module', 'main'],
  // Unused functions stay, so that coverage reports them as not run (#331).
  treeShaking: false,
};

rmSync(out, { recursive: true, force: true });
await Promise.all([
  esbuild.build({
    ...common,
    entryPoints: globSync('test/unit/**/*.test.ts', { cwd: root }),
    outdir: out,
    outbase: 'test',
  }),
  esbuild.build({
    ...common,
    entryPoints: [path.join(shared, 'support', 'openHandles.ts')],
    outfile: path.join(out, 'support', 'openHandles.js'),
  }),
  esbuild.build({
    ...common,
    entryPoints: [path.join(shared, 'mock-agent', 'mockAgent.ts')],
    outfile: path.join(out, 'mock-agent', 'mockAgent.js'),
  }),
]);
cpSync(path.join(shared, 'mock-agent', 'scenarios'), path.join(out, 'mock-agent', 'scenarios'), {
  recursive: true,
});
