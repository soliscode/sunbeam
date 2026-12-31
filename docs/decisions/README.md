# Decision records

Architecture decisions that span more than one spec or phase, starting with the roadmap for Sunbeam Server, remote
access and mobile apps (#318). Each record states the context, the decision, what was rejected and what follows from
it. Specs in `docs/specs/` describe behavior; records here explain the structure that the specs build on.

A record is not edited once accepted, except to fix mistakes or link related work. A later decision that changes it
gets a new record that names the one it replaces, and the old record's status becomes "Replaced by NNNN".

| Record | Title | Status | Issue |
| --- | --- | --- | --- |
| [0001](0001-monorepo-and-releases.md) | Monorepo layout, release and versioning model | Accepted | #395 |
| [0002](0002-hosts-and-clients.md) | Headless core with embedded and server hosts | Accepted | #396 |

## Format

File name `NNNN-short-title.md`, numbered in order. Sections: Status (Proposed, Accepted or Replaced by NNNN, with the
date), Context, Decision, Alternatives considered, Consequences, and Follow-up where tasks depend on the record.
