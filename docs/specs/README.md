# Sunbeam — specification prompts

These files specify a VS Code extension for supervising several AI coding sessions (Claude Agent,
Codex, Antigravity to start with) through the Agent Client Protocol, with deep links into VS Code's
own Git, diff and Explorer views.

## How to use them

1. Create the repo and copy these files into `docs/specs/`.
2. Start a coding session in the repo and give it the first prompt below, then one phase at a time.
   Review and test after each phase before moving on.

> Read `docs/specs/00-overview.md`, then implement `docs/specs/0N-<name>.md`. Follow the overview's
> decisions; where the live ACP docs, VS Code API or GitLens differ from the spec, follow reality and
> record the deviation in `docs/STATUS.md`. Finish only when the phase's acceptance criteria pass.

## Files

| File | Content |
| --- | --- |
| `00-overview.md` | Product spec, decisions, ACP mapping, data model, UI spec, git/link rules, phase plan |
| `01-scaffold-acp-connection.md` | Skeleton, harness registry, ACP client, client handlers, protocol traffic log, mock agent |
| `02-session-model.md` | Session store, v1/v2 adapters, running-state derivation, subagents, plans, usage, config, modified files |
| `03-sessions-panel.md` | Sessions Panel TreeView, collapsed/expanded rows, config pickers, single/double click |
| `04-session-info-panel.md` | Session Info Panel: branch, plans, modified files, subagents, drill-in + Back |
| `05-git-and-diff-links.md` | Git service, base-branch recording, merge-base diffs, GitLens/built-in graph, context menus |
| `06-chat-view.md` | Chat editor tab per session, rendered transcript, prompting, permissions, links out |
| `07-new-session-worktrees-management.md` | New Session + new worktree, worktree cleanup, archive/group/filter (Pin removed, #102), attention signals |
| `08-reconnect-and-hardening.md` | Reconnect after reload, resilience, packaging, roadmap |
| `protocol-v1.md` | Sunbeam protocol v1 between clients and hosts: handshake, snapshot and events, resume, transcripts, interactions, prompt queue, methods, versioning, errors (roadmap 0.3, #397) |

## Things the coding session must verify (the spec flags these)

- Current npm name/version of the ACP TypeScript SDK and the ACP Registry `agent.json` shape.
- Whether the chosen VS Code engine version lets an extension contribute views to the secondary side bar.
- Exact command IDs for the built-in Source Control Graph and GitLens Commit Graph.
- Agent support for `session/resume` / `session/load` / `session/list` in each harness.
