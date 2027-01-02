/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { statusLetter } from '../../src/git/status';
import {
  BUILTIN_GRAPH_FOCUS,
  GITLENS_ID,
  GITLENS_SHOW_GRAPH,
  GITLENS_SHOW_IN_GRAPH,
  openBranchGraph,
  type GraphDeps,
} from '../../src/links/branchGraph';

suite('Git extension states', () => {
  test('status letters from the Git extension Status enum', () => {
    assert.deepEqual([1, 5, 6, 3, 4, 7, 9, 0, 18].map(statusLetter), [
      'A',
      'M',
      'D',
      'R',
      'C',
      'U',
      'A',
      'M',
      'M',
    ]);
  });
});

suite('branch graph launcher', () => {
  function deps(options: { gitlens?: boolean; active?: boolean; commands: string[] }) {
    const calls: unknown[][] = [];
    let activated = false;
    const d: GraphDeps = {
      getExtension: (id) =>
        options.gitlens && id === GITLENS_ID
          ? {
              isActive: options.active ?? false,
              activate: () => {
                activated = true;
                return Promise.resolve();
              },
            }
          : undefined,
      executeCommand: (command, ...args) => {
        calls.push([command, ...args]);
        return Promise.resolve();
      },
      getCommands: () => Promise.resolve(options.commands),
    };
    return { d, calls, activated: () => activated };
  }

  test('GitLens installed: activates it and shows the branch in its Commit Graph', async () => {
    const t = deps({
      gitlens: true,
      commands: [GITLENS_SHOW_IN_GRAPH, GITLENS_SHOW_GRAPH, BUILTIN_GRAPH_FOCUS],
    });
    const outcome = await openBranchGraph({ branch: 'feature/x', repoRoot: '/repo' }, t.d);
    assert.equal(outcome, 'gitlens');
    assert.equal(t.activated(), true);
    assert.deepEqual(t.calls, [
      [
        GITLENS_SHOW_IN_GRAPH,
        {
          ref: {
            refType: 'branch',
            id: '/repo|heads/feature/x',
            name: 'feature/x',
            ref: 'feature/x',
            remote: false,
            repoPath: '/repo',
          },
        },
      ],
    ]);
  });

  test('GitLens with a detached HEAD opens its graph without a branch', async () => {
    const t = deps({
      gitlens: true,
      active: true,
      commands: [GITLENS_SHOW_IN_GRAPH, GITLENS_SHOW_GRAPH],
    });
    assert.equal(await openBranchGraph({ repoRoot: '/repo' }, t.d), 'gitlens');
    assert.deepEqual(t.calls, [[GITLENS_SHOW_GRAPH]]);
  });

  test('without GitLens (or built-in only) the Source Control Graph is focused', async () => {
    const without = deps({ commands: [BUILTIN_GRAPH_FOCUS] });
    assert.equal(await openBranchGraph({ branch: 'b', repoRoot: '/r' }, without.d), 'builtin');
    assert.deepEqual(without.calls, [[BUILTIN_GRAPH_FOCUS]]);
    const builtInOnly = deps({
      gitlens: true,
      commands: [GITLENS_SHOW_IN_GRAPH, BUILTIN_GRAPH_FOCUS],
    });
    assert.equal(
      await openBranchGraph({ branch: 'b', repoRoot: '/r' }, builtInOnly.d, { builtInOnly: true }),
      'builtin',
    );
    assert.equal(builtInOnly.activated(), false, 'GitLens untouched');
  });

  test('no graph command at all degrades to "unavailable"', async () => {
    const t = deps({ commands: [] });
    assert.equal(await openBranchGraph({ branch: 'b', repoRoot: '/r' }, t.d), 'unavailable');
    assert.deepEqual(t.calls, []);
  });
});
