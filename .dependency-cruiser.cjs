/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Architecture rules from docs/specs/00-overview.md §4, enforced on every src/ (`npm run arch`).
// It covers the extension (apps/vscode) and the core (packages/core); paths are relative to the repository root.
// dependency-cruiser 18 — https://github.com/sverweij/dependency-cruiser
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment:
        'Circular dependencies make modules impossible to reason about or test in isolation.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'ui-not-to-acp',
      severity: 'error',
      comment:
        'Views, chat, links and attention read from model/ (SessionStore) only — never from ACP connections.',
      from: { path: '^(apps/vscode|packages/core)/src/(views|chat|links|attention)/' },
      to: { path: '^(apps/vscode|packages/core)/src/acp/' },
    },
    {
      name: 'only-acp-imports-sdk',
      severity: 'error',
      comment: 'All ACP v1/v2 differences live in acp/; nothing else may use the ACP SDK directly.',
      from: {
        path: '^(apps/vscode|packages/core)/src/',
        pathNot: '^(apps/vscode|packages/core)/src/acp/',
      },
      to: { path: 'node_modules/@agentclientprotocol/sdk/' },
    },
    {
      name: 'only-git-accesses-git-api',
      severity: 'error',
      comment:
        'Only git/ may use the vscode.git extension API typings (apps/vscode) or the git CLI wrapper (packages/core): ' +
        'put them under src/git/api/, src/git/vendor/ or src/git/cli/. Literal access is also blocked by ESLint.',
      from: {
        path: '^(apps/vscode|packages/core)/src/',
        pathNot: '^(apps/vscode|packages/core)/src/git/',
      },
      to: { path: '^(apps/vscode|packages/core)/src/git/(api|vendor|cli)/' },
    },
    {
      name: 'core-no-vscode',
      severity: 'error',
      comment:
        'The core runs without VS Code (decision record 0002): what it needs from the editor goes behind an interface.',
      from: { path: '^packages/core/' },
      // `vscode` resolves to its typings package.
      to: { path: ['^vscode$', 'node_modules/@types/vscode/'] },
    },
    {
      name: 'packages-not-to-apps',
      severity: 'error',
      comment: 'Packages are shared by the apps and never import from one.',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'model-not-to-ui',
      severity: 'error',
      comment: 'The model is UI-agnostic.',
      from: { path: '^(apps/vscode|packages/core)/src/model/' },
      to: { path: '^(apps/vscode|packages/core)/src/(views|chat|links|attention)/' },
    },
    {
      name: 'webview-no-vscode',
      severity: 'error',
      comment:
        'The webviews run in a browser sandbox: they talk to the extension via postMessage only.',
      from: { path: '^(apps/vscode|packages/core)/src/(chat|views/newSession)/webview/' },
      // `vscode` resolves to its typings package.
      to: { path: ['^vscode$', 'node_modules/@types/vscode/'] },
    },
    {
      name: 'webview-no-node-builtins',
      severity: 'error',
      comment: 'The webviews run in a browser sandbox without Node.js.',
      from: { path: '^(apps/vscode|packages/core)/src/(chat|views/newSession)/webview/' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'webview-only-webview',
      severity: 'error',
      comment:
        'A webview bundle must not pull in extension-host modules (webview code may share webview modules).',
      from: { path: '^(apps/vscode|packages/core)/src/(chat|views/newSession)/webview/' },
      to: {
        path: '^(apps/vscode|packages/core)/src/',
        pathNot: '^(apps/vscode|packages/core)/src/(chat|views/newSession)/webview/',
      },
    },
    {
      name: 'no-test-from-src',
      severity: 'error',
      comment: 'Production code must not depend on test code.',
      from: { path: '^(apps/vscode|packages/core)/src/' },
      // The packages' own tests, and the mock agent at the repository root.
      to: { path: ['^test/', '^(apps|packages)/[^/]+/test/'] },
    },
    {
      name: 'not-to-dev-dep',
      severity: 'error',
      comment:
        'src/ is bundled into the VSIX: runtime imports must come from "dependencies". Type-only imports ' +
        '(e.g. @types/*) are fine.',
      from: { path: '^(apps/vscode|packages/core)/src/' },
      to: {
        dependencyTypes: ['npm-dev'],
        // `npm`: also a production dependency of the package (the root declares the ACP SDK for the mock agent).
        dependencyTypesNot: ['type-only', 'npm'],
        pathNot: 'node_modules/@types/',
      },
    },
    {
      name: 'no-non-package-json',
      severity: 'error',
      comment: 'Every npm dependency must be declared in package.json.',
      from: {},
      to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
    },
    {
      name: 'not-to-unresolvable',
      severity: 'error',
      comment: 'Imports must resolve. `vscode` is provided by the extension host at runtime.',
      from: {},
      to: { couldNotResolve: true, pathNot: '^vscode$' },
    },
    {
      name: 'no-orphans',
      severity: 'warn',
      comment: 'Module is neither imported nor importing anything — likely dead code.',
      from: {
        orphan: true,
        pathNot: [
          '\\.d\\.ts$',
          // Entry points.
          '^apps/vscode/src/extension\\.ts$',
          '^apps/vscode/src/chat/webview/main\\.ts$',
          '^apps/vscode/src/views/newSession/webview/main\\.ts$',
          '^apps/vscode/src/chat/webview/promptEditor\\.ts$',
          '^apps/vscode/src/chat/webview/promptLibraryEditor\\.ts$',
          '^apps/vscode/src/chat/webview/harnessManager\\.ts$',
          '^apps/vscode/src/chat/webview/presetManager\\.ts$',
        ],
      },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // A dependency may be declared by the package itself or by the root.
    combinedDependencies: true,
    tsConfig: { fileName: 'apps/vscode/tsconfig.json' },
    // Count `import type` too, so the architecture rules cover type-level coupling.
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      // The ACP SDK is ESM-only and exposes subpaths (e.g. /experimental/v2) through package "exports".
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'types', 'default'],
      mainFields: ['module', 'main', 'types'],
      extensions: ['.ts', '.js', '.mjs', '.cjs', '.d.ts'],
    },
    reporterOptions: {
      dot: {
        collapsePattern: 'node_modules/(?:@[^/]+/[^/]+|[^/]+)',
      },
    },
  },
};
