# Phase 5 — Git integration and links to VS Code views

## Before you start

Read `docs/specs/00-overview.md` (§7, §6.2) and `docs/STATUS.md`. Read the built-in Git extension
API typings (`extensions/git/src/api/git.d.ts` in the VS Code repo for your engine version) and
GitLens's `package.json` for its Commit Graph command IDs and arguments. Confirm the built-in Source
Control Graph view/command IDs for your engine version with `vscode.commands.getCommands(true)`.

## Goal

Real branch/base/merge-base data for every session and subagent, and every link from the panels
into VS Code's own Git, diff, multi-diff, Explorer and Source Control views.

## Requirements

### 1. GitService (`git/`)

- Wrap the `vscode.git` API v1 (wait for it to be enabled; handle the Git extension being disabled
  → all git sections hidden, one-time info message).
- `getRepository(cwd)`: find the repo containing cwd; if cwd is a worktree not yet open in SCM, open
  it via `api.openRepository(uri)`.
- `isWorktreeRoot(path)` (used by the store's `isWorktree`), `currentBranch(cwd)`, `headCommit`,
  `defaultBranch(repo)` (`origin/HEAD` → `main` → `master`), `mergeBase(cwd, baseRef)`,
  `diffNameStatus(cwd, ref)` + untracked files, `toGitUri(file, ref)`.
- React to repository state changes (branch switch, commits) → update branch/merge-base caches and
  emit store events.

### 2. Base-ref recording (`BaseRefRecorder`)

- On top-level session creation: record `baseRef` = current branch, `startCommit` = HEAD (into the
  `SessionRecord`). If phase 7's "new worktree" flow created a branch, that flow passes the source
  branch as `baseRef`.
- On first sight of a subagent whose effective cwd is a different worktree: in-memory
  `baseRef` = parent's current branch, `startCommit` = the worktree's HEAD at first sight.
- Merge-base resolution order per overview §7 (incl. "branch == baseRef ⇒ merge-base with its upstream, else
  HEAD", #107; was `startCommit`).
  Cache per (cwd, HEAD, baseRef).

### 3. LinkService — implement for real

| Action | Behavior |
| --- | --- |
| `openBranchGraph(node)` (Branch row click) | If `eamodio.gitlens` installed: activate it and run its Commit Graph command focused on the branch (and on the right repo/worktree). Else: open the repo in SCM, focus the built-in Source Control Graph view, select that repository. If neither command exists, show a warning with "Copy Branch Name". |
| `openAllChanges(node)` (Branch ▸ Open All Changes) | `vscode.changes` with title `<branch> vs merge-base (<short sha>)` and tuples for every git-derived changed file (added: original = undefined/empty; deleted: modified = undefined/empty). |
| `openInBuiltInGraph(node)` | Built-in graph path above, even when GitLens is installed. |
| `copyBranchName(node)` | Clipboard. |
| `openFileDiff(node, path)` (file click) | `vscode.diff(toGitUri(path, mergeBase), fileUri, "<name> (merge-base ↔ working tree)")`; handles added/deleted/untracked/outside-repo (outside repo → fall back to the agent's last `oldText` vs current file, titled accordingly). |
| `openFile(path)` | `vscode.window.showTextDocument`. |
| `openChangesVsHead(path)` | `vscode.diff(toGitUri(path,'HEAD'), fileUri, …)` (same as SCM "Open Changes"). |
| `revealInExplorer(path)` | `revealInExplorer` command. |
| `revealInScm(path)` | Focus SCM view on the right repo and reveal the resource if supported; else open SCM view. |
| `copyPath` / `copyRelativePath` | Clipboard (relative to the repo root of that file). |
| `openPlan(plan)` | Markdown plan with `path` → open file; else virtual read-only doc `sunbeam-plan:/<session>/<planId>.md` via `TextDocumentContentProvider`, rendered with the Markdown preview command. |

### 4. Context menus (package.json `menus.view/item/context`)

- Branch row: Open All Changes, Open in Built-in Graph, Copy Branch Name.
- File row: Open File, Open Changes vs HEAD, Reveal in Explorer, Reveal in Source Control,
  Copy Path, Copy Relative Path. Also put Open File as an inline action icon (`$(go-to-file)`).

### 5. "All branch changes" toggle

Implement the git-derived list for the Modified Files section (overview §6.2): `diffNameStatus`
against the merge-base plus untracked, status letters via `FileDecorationProvider` (A/M/D/R/U with
git decoration colors). Remember toggle per session; default from `sunbeam.modifiedFiles.defaultView`.
Agent-evidenced files that also appear get a small "agent" marker in the description.

## Out of scope

Creating worktrees (phase 7), chat.

## Acceptance criteria

- Integration tests on a temp git repo (create repo, base branch, feature branch, worktree):
  merge-base resolution incl. branch==base and deleted base fallback; diff opens with the right left
  URI (assert via `window.tabGroups` tab input `TabInputTextDiff`); multi-diff opens with expected
  resources (`TabInputTextMultiDiff` where available); worktree subagent gets its own branch and
  merge-base; branch switch in the repo updates the panel.
- GitLens path covered by a test that stubs `vscode.extensions.getExtension('eamodio.gitlens')` and
  asserts the command invoked; built-in path covered without it.
