# Roadmap

Deferred work (overview D10 and the phase 8 spec). Each item becomes a GitLab work item when it is scheduled.

| Item | What | Notes |
| --- | --- | --- |
| Permission approvals in the diff editor | Approve or reject an agent's edit from the diff editor, not only from the chat card | Needs a diff-editor contribution that answers `session/request_permission`; never auto-approve |
| Aggregate cost header | Total cost across sessions in the Sessions view | A session's cost already includes its descendants (ACP), so never add child costs to a parent |
| Fork session | Start a new session from a point in an existing one | Waits for ACP fork support in the agents |
| Persistent agent host | Agent processes that outlive the VS Code window | Today sessions reconnect after a reload through `session/resume` or `session/load`; a host process would keep turns running |
| Local-model harnesses | Harbor, MLX, Ollama | Reached through an ACP agent such as goose, or a thin adapter; harness definitions are data, so these are configuration |
| ACP v2 by default | Make `experimental.protocolV2` the default | Once v2 is stable and the main harnesses negotiate it; v1 stays the fallback |

Open follow-ups from earlier phases are tracked as work items in
<https://gitlab.com/soliscode/soliscode-ai-coder/-/work_items>.
