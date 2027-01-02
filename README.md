# Sunbeam

Run and supervise several AI coding sessions at once (Claude Agent, Codex, Antigravity, or any agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com)) from VS Code. Website:
[soliscode.com/sunbeam](https://soliscode.com/sunbeam).

What the extension does, its settings and its privacy notes are in the
[extension's README](apps/vscode/README.md), which is also its Marketplace page.

## Repository layout

| Folder | What it is |
| --- | --- |
| [`apps/vscode/`](apps/vscode) | The VS Code extension: sources, tests, build and packaging scripts, changelog |
| [`packages/core/`](packages/core) | The headless core, without VS Code: agent connections, protocol adapters and the session model |
| [`test/mock-agent/`](test/mock-agent) | The scriptable mock ACP agent the tests run against |
| [`test/support/`](test/support) | Test helpers shared by the packages |
| [`scripts/`](scripts) | Repository-wide scripts: secret scan, vulnerability scan, release checks |
| [`docs/`](docs) | Specifications, decision records and the status log |
| [`site/`](site) | The website, a separate package with its own install and checks |

`apps/*` and `packages/*` are npm workspaces with one lockfile at the root
([decision record 0001](docs/decisions/0001-monorepo-and-releases.md)). Run `npm install` and every command below from
the root.

## Development

- `npm run build` | `npm run watch` | `npm test` | `npm run package`
- `npm run check` (format, types, lint, architecture, unused code, Markdown, spelling) and `npm run check:full`
  (`check`, the vulnerability scan, tests, the packaging gate and the VSIX smoke test). `npm run release` adds a
  full-history secret scan and writes the VSIX and its CycloneDX SBOM. The scans need
  `brew install osv-scanner gitleaks`.
- Releases: raise the version in `apps/vscode/package.json` and add its `apps/vscode/CHANGELOG.md` section in a pull
  request, then push a `vX.Y.Z` tag on the merge commit. GitHub Actions runs `npm run release`, publishes to the
  Marketplace and creates the GitHub release (steps in [`docs/STATUS.md`](docs/STATUS.md), #298).
- F5 launches the Extension Development Host. In development mode the `Sunbeam: Dev: …` commands
  start a session with any harness and send prompts.
- Design and status: [`docs/specs/00-overview.md`](docs/specs/00-overview.md), [`docs/STATUS.md`](docs/STATUS.md),
  [`docs/ROADMAP.md`](docs/ROADMAP.md).

## License

[MIT](LICENSE) © 2026 the Sunbeam contributors. Third-party packages bundled in the extension are listed in
[its notices](apps/vscode/THIRD_PARTY_NOTICES.md).
