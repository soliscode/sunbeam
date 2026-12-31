# 0001: Monorepo layout, release and versioning model

- **Status:** Accepted, 2026-12-31
- **Issue:** #395 (roadmap task 0.1)
- **Roadmap:** #318, sections 4 (repository organization), 6 (build and release flow) and 10 (decision O9)

## Context

Sunbeam is one VS Code extension in one repository today: the extension's sources are in `src/`, its tests in `test/`,
and one `package.json` at the root holds every build, check and release script. The website in `site/` is its own
npm package with its own lockfile and gate. Releases are a `vX.Y.Z` tag on `main`, which
`.github/workflows/release.yml` turns into a Marketplace release (#298).

The roadmap (#318) adds a headless core shared by two hosts, a public protocol and client SDK, a per-user server
(`sunbeamd`), a desktop app, a relay, a CLI, a web test client and mobile apps, and later IntelliJ IDEA and Eclipse
plugins. These parts share code (the core, the protocol types, the crypto package) and must change together when the
protocol changes, but they ship through different channels on different schedules: the VS Code Marketplace, npm, OS
installers and package managers, Cloudflare and app stores.

This record decides where that code lives, how it is versioned and how each part is released. It is the input for
roadmap tasks 1.1 (move to workspaces) and 1.4 (Changesets, tags, Turborepo).

## Decision

### One monorepo

All Sunbeam code lives in this repository (`soliscode/sunbeam`). A protocol change and every client that uses it land
in one pull request, and one issue tracker keeps the existing issue numbers valid.

```text
sunbeam/
  packages/
    protocol/     wire schema (zod → JSON Schema), versioning              published to npm
    client/       TypeScript client SDK                                    published to npm
    core/         ACP client, adapters, SessionStore/Service, services     internal
    crypto/       pairing and end-to-end encryption                        internal
    client-jvm/   Java client library for the IDE plugins (later)          Maven, decided with 8.8 / 8.9
  apps/
    vscode/       the extension (moved with its git history)               VS Code Marketplace
    server/       sunbeamd                                                 installers (with desktop)
    desktop/      Tauri tray / menu bar app (src-tauri/)                   installers (with server)
    relay/        Cloudflare Worker and Docker image                       Cloudflare, GHCR
    mobile/       Expo app                                                 app stores
    cli/          sunbeam CLI, reference third-party client                decided in 4.9
    web/          web test client, reference remote client                 not released
    intellij/     IntelliJ IDEA plugin (later)                             JetBrains Marketplace
    eclipse/      Eclipse plugin (later)                                   p2 update site
  test/mock-agent/  scriptable mock ACP agent, shared by every package's tests
  site/          the website: stays outside the workspaces (see below)
  docs/          specs, decision records, public protocol docs
  scripts/       repository-wide scripts (release checks, secrets, vulnerability scan)
```

Folders are created by the task that first needs them, not up front.

Separate repositories exist only where a package manager requires them:

| Channel | Where it lives |
| --- | --- |
| Homebrew tap (cask and formula) | `soliscode/homebrew-sunbeam` |
| winget | Pull requests to `microsoft/winget-pkgs` |
| AUR | The AUR's own git repository |
| apt / dnf repositories | The hosted repository service chosen in 0.6 (#400) |

These hold only packaging metadata that the release pipeline (5.7) updates; no source code.

### Workspaces and tooling

- **npm workspaces** for `packages/*` and `apps/*` (the JavaScript and TypeScript ones). One root `package-lock.json`.
  npm is already the package manager, so the switch is a `workspaces` field, not a new tool. (The roadmap says npm
  workspaces are "already in use"; they are not: today there is a single package.)
- **Internal dependencies** name the sibling package with the version `*` (npm workspaces do not support the
  `workspace:` protocol) and resolve to the local folder.
- **Internal packages are bundled, not built separately.** `packages/core` and `packages/crypto` are TypeScript
  sources that esbuild bundles into the extension, the server and the other apps. Only published packages
  (`protocol`, `client`) have a build of their own (ESM and type declarations).
- **Shared configuration stays at the root:** `tsconfig.base.json`, `eslint.config.mjs`, `.prettierrc`,
  `.markdownlint-cli2.jsonc`, `cspell.json`, `.dependency-cruiser.cjs`, `knip.json`, `lefthook.yml`,
  `.gitleaksignore`. Each package has a `tsconfig.json` that extends the base, and the ESLint and dependency-cruiser
  configs gain per-package rules (for example "no `vscode` in `packages/core`", task 2.1). Every TS and JS file
  keeps the MIT copyright header (#335).
- **Configuration that belongs to one package moves with it.** For the extension: `.vscodeignore`, `.c8rc.json`,
  `stryker.config.mjs`, `.vscode-test`, `media/`, `CHANGELOG.md`, `THIRD_PARTY_NOTICES.md`, the packaging, coverage
  and smoke scripts, and its coverage and mutation floors. New packages set their own floors when they get tests.
- **Turborepo** runs the per-package tasks (`build`, `typecheck`, `lint`, `test`, `check`) in dependency order and
  caches their results locally. No remote cache: it would need an account and a token, and the local cache is
  enough until CI (1.2) shows otherwise.
- **The root keeps the commands developers use today.** `npm run build`, `check`, `check:full`, `test`, `coverage`,
  `mutation` and `release` run from the root and reach every package through Turborepo. Repository-wide steps (the
  full-history secret scan, the vulnerability scan of the root lockfile, Markdown and spelling over `docs/`) stay root
  scripts.
- **One Node.js version** for the whole repository, set once in the root `package.json` `engines` field and used by
  every workflow (Node 26 today, as in `release.yml`).
- **`site/` stays outside the workspaces** (user decision, #395): its own install, lockfile, `npm run check` and
  `npm run deploy`, unchanged. It can join later as `apps/site` if a shared install or cache becomes worth the move.

### Moving the extension (task 1.1)

- The extension moves to `apps/vscode` with `git mv`, in a commit that only renames files, so `git log --follow` and
  `git blame` keep its history. Path fixes (scripts, configs, launch configurations) go in the following commits.
- Its package keeps the name `sunbeam` and the publisher `soliscode`: the Marketplace identifier
  `soliscode.sunbeam` never changes. The other packages are new names (below).
- `.vscode/launch.json` and `tasks.json` stay at the root, pointing into `apps/vscode`, so F5 still starts the
  Extension Development Host from the repository root.

### Package names (O9)

The npm scope is **`@soliscode`** (user decision, #395). `@sunbeam` is an existing npm organization owned by an
unrelated account (no packages); `@soliscode` is free and matches the GitHub organization and the Marketplace
publisher. The npm organization has to be created before the first publish in E3.

Every workspace package is named `@soliscode/sunbeam-<folder>` (`@soliscode/sunbeam-protocol`,
`@soliscode/sunbeam-client`, `@soliscode/sunbeam-core`, `@soliscode/sunbeam-server`, ...), whether or not it is
published, so a name never has to change when a package starts publishing. The `sunbeam-` prefix keeps room for other
`@soliscode` projects. Exception: the extension stays `sunbeam` (above). Unpublished packages are `"private": true`.

### Versions

- **Each released product has its own semantic version**, managed by **Changesets** in independent mode: a pull request
  that changes a released package adds a changeset (patch, minor or major, and a line for the changelog); a "Version
  Packages" pull request then raises the versions and writes each package's `CHANGELOG.md`.
- **What has a version of its own:**

  | Product | Packages | Tag |
  | --- | --- | --- |
  | VS Code extension | `apps/vscode` | `vscode-vX.Y.Z` |
  | Sunbeam Server and desktop app | `apps/server`, `apps/desktop` (one version, one release) | `server-vX.Y.Z` |
  | Protocol | `packages/protocol` | `protocol-vX.Y.Z` |
  | Client SDK | `packages/client` | `client-vX.Y.Z` |
  | Relay and push gateway | `apps/relay` | `relay-vX.Y.Z` |
  | Mobile app | `apps/mobile` | `mobile-vX.Y.Z` |
  | IntelliJ IDEA, Eclipse plugins (later) | `apps/intellij`, `apps/eclipse` | `intellij-v*`, `eclipse-v*` |

  The server and the desktop app ship together in one installer, so they share one version (Changesets `fixed`
  group). Internal packages (`core`, `crypto`, `web`) are not released and have no tags; their changes reach users
  through the products that bundle them, whose changesets describe them.
- **The extension continues from 1.1.0.** Tags `v1.0.0` and `v1.1.0` stay as history; the first release after 1.4
  is tagged `vscode-v1.2.0` (or whatever the next version is). Until 1.4 lands, releases keep using `vX.Y.Z`.
- **New packages start at 0.1.0** and reach 1.0.0 when they are released to users (the server at R3, the protocol
  and client SDK when the protocol is declared stable).
- **The protocol package version is not the wire protocol version.** The wire version and its negotiation are
  defined by the protocol spec (0.3, #397); the package version follows semantic versioning of the TypeScript API.
  A new wire version is at least a minor package release.

### Releases

- **One tag, one product.** Pushing `<product>-vX.Y.Z` on a commit of `main` runs that product's release workflow
  only, after the same checks as today (version matches the tag, a changelog section exists, the commit is on `main`).
- **The extension's workflow keeps its file name** `.github/workflows/release.yml`: the Marketplace's Trusted
  Publishing policy trusts the file by name. Task 1.4 changes its trigger from `v*` to `vscode-v*`. Other products
  get their own workflow files.
- **Never tag or publish without the user asking** (AGENTS.md); Changesets only opens the version pull request, it does
  not publish on merge.
- **CI is path-filtered** (1.2): a pull request runs the checks of the packages it changes and of the packages that
  depend on them, which Turborepo derives from the workspace graph. A change to shared root configuration runs
  everything.
- Signing secrets live in protected GitHub environments that only tag-triggered release workflows can use (§6 of the
  roadmap; accounts in 0.8, #403).

## Alternatives considered

- **Separate repositories per product** (extension, server, protocol, mobile, relay). Rejected: a protocol change
  would need coordinated pull requests and releases across repositories before any client could use it, the core
  would have to be published just to be shared, and the issue history would split.
- **pnpm or Yarn workspaces.** Rejected for now: npm is already used everywhere (scripts, release workflow,
  `vsce`), and npm workspaces cover what the plan needs. Revisit only if installs or the `*` internal versions cause
  real problems.
- **Nx instead of Turborepo.** Rejected: Turborepo only needs a task list in `turbo.json` and leaves each package's
  scripts as they are; Nx brings its own plugins and project configuration.
- **One version for everything (lockstep).** Rejected: the extension, server, phone app and relay ship through
  different channels at different speeds; a fix to the relay should not release a new extension. Version skew is
  handled by protocol negotiation instead (roadmap §6).
- **Moving `site/` into `apps/site` now.** Rejected for now (user decision, #395): it is already independent and has
  its own deploy, and moving it adds churn to 1.1 without a benefit yet.
- **`@sunbeam` as the npm scope.** Not available (above).

## Consequences

- 1.1 (#405) can start once #312 has landed: it adds `workspaces`, moves the extension and keeps every root command
  working. The move touches nearly every path in scripts and configs, so it is its own pull request with no other
  changes.
- 1.4 (#408) adds Changesets (independent mode, the `fixed` group for server and desktop), `turbo.json`, and moves the
  extension release to `vscode-v*` tags. Two Changesets defaults don't fit and need configuring: the extension's
  package is `"private": true`, so private packages must be versioned (`privatePackages.version`); and
  `changeset tag` would write `sunbeam@1.2.0`-style tags, so the product tags above are created by our release
  process instead.
- `CHANGELOG.md` moves to `apps/vscode/CHANGELOG.md` and from then on is written by Changesets;
  `scripts/release-version.mjs` reads the changelog and version of the package being released.
- AGENTS.md, the overview's folder layout (§4) and the STATUS Tooling table need updating when the move lands (1.1,
  and the overview in 0.7, #402).
- Contributors install once at the root (`npm install`) for everything except `site/`.

## Follow-up

- Create the `@soliscode` npm organization before the first publish (E3, task 3.1 or 3.2).
- Decide whether the `sunbeam` CLI is published to npm (with a `sunbeam` command) in 4.9 (#427).
- Decide how `packages/client-jvm` is published (Maven Central or bundled in each plugin) in 8.8 / 8.9.
