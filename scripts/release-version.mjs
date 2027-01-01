/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

// Release checks for the GitHub Actions release workflow (#298), before anything is built or published:
//   node scripts/release-version.mjs [tag] [--notes <file>]
// - With a tag (`v1.2.3`): fails unless it is `v` + `version` in package.json, so a tag never publishes another version.
// - Always: fails unless CHANGELOG.md has a `## [<version>]` section, so every release has notes.
// - `--notes <file>`: writes that section (without its heading) to the file, as the GitHub release notes.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** The released package: the VS Code extension. */
const root = path.resolve(import.meta.dirname, '..', 'apps', 'vscode');
const args = process.argv.slice(2);
const notesAt = args.indexOf('--notes');
const notesFile = notesAt === -1 ? undefined : args[notesAt + 1];
if (notesAt !== -1 && notesFile === undefined) fail('--notes needs a file name.');
const tag = args.find((a, i) => !a.startsWith('--') && (notesAt === -1 || i !== notesAt + 1));

const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
  fail(`package.json has no plain x.y.z version (found ${JSON.stringify(version)}).`);
}
if (tag !== undefined && tag !== `v${version}`) {
  fail(
    `The tag ${tag} does not match the version in package.json (${version}).\n` +
      `Raise the version in a pull request first, then tag its merge commit v${version}.`,
  );
}

const notes = changelogSection(readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), version);
if (notes === undefined) fail(`CHANGELOG.md has no "## [${version}]" section.`);
if (notesFile !== undefined) writeFileSync(notesFile, `${notes}\n`);
console.log(
  `Release ${version}${tag === undefined ? '' : ` (tag ${tag})`}: version and changelog match.`,
);

/**
 * The body of the `## [version]` section, up to the next `## ` heading; undefined when missing or empty.
 * @param {string} changelog
 * @param {string} version
 */
function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  const body = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  return body === '' ? undefined : body;
}

/** @param {string} message @returns {never} */
function fail(message) {
  console.error(message);
  process.exit(1);
}
