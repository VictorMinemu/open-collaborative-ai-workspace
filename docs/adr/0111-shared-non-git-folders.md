# ADR-0111 · Shared Work Zone folders without Git

**Status** Accepted

**Date** 2026-12-21

Amends [ADR-0080](0080-physical-checkout-ownership.md) and the one-writer rule of PRD principle 4
("one runtime executes per working tree") for folders without Git only. Git folders are unchanged.

## Context

Since 0.7 a Work Zone project admits one active session per device. The API arbiter
(`checkoutWriter`) counts every session of the project on that device in `provisioning`, `idle`,
`running`, `waiting_approval` or `host_offline` as the folder's writer. The device takes an
exclusive native claim per physical tree (ADR-0080). A second session therefore receives the
"This folder is in use" choice, and Retry returns `409 checkout_unavailable` while any of those
sessions exists.

In v0.6.8, a folder without Git accepted any number of sessions. Teams relied on this for document
and content folders that have no repository. On the staging server, six parked `host_offline`
sessions that another member had started on the non-Git project "Agente_Respuestas" refused every
new session from the owner. Retry was refused too. A folder without Git also has no committed base,
so the separate copy choice cannot help.

## Decision

The owner decided that a folder without Git is shared again:

- **API.** `checkoutWriter` returns no writer when the device reports the project as not a Git
  repository (`projects.git = false`). A new start and the Retry choice both use that answer. Hello
  and recovery relaunches never call the arbiter. A start never parks a session for another session
  in the same folder, whatever its member or status, including `host_offline`. A folder whose Git
  state is unknown (`null`) keeps the one-writer rule.
- **Device.** `reserveCheckout` takes the native exclusive claim only for a tree inside a Git
  repository. A folder without Git gets a shared, in-process binding. Its sessions never refuse each
  other, either in one daemon or across profiles. Each binding still pins the physical folder and
  rechecks it before writes and turns. It also checks the session, owner, directory, permission mode
  and registration exactly as before. Its adapters start directly, without the native writer
  supervisor. The native helper and its pinned binaries do not change.
- **Git keeps one writer.** A tree in a repository keeps the native claim, the conflict choices
  (copy, retry and cancel) and every ADR-0080 rule. In one daemon, a shared folder and a Git writer
  that it contains (or that contains it) still refuse each other. A shared folder that becomes a
  repository during a session keeps its live sessions. A new Git writer waits until they end.
- **Notice.** The web client shows no banner. A later change will have the agent warn users through
  an OCW tool. It will explain the shared folder and offer to set up Git.

Permissions, admission, consent, approvals, path rules and audit do not change.

## Consequences

- Two sessions can edit the same file in a folder without Git, and one session can overwrite
  another session's changes. The owner accepted this risk. Mitigations: the agent-delivered warning
  (follow-up), and setting up Git, which brings back one writer and the separate copy choice.
- Sessions in a folder without Git hold no native record. A Git writer started by another daemon
  profile in a repository nested in that folder does not see them. In-process overlap is still
  refused.
- A daemon older than this change still refuses a second writer with `checkout_busy`. The API then
  offers Retry and Cancel, and Retry is no longer refused while other sessions use the folder. The
  daemon updates with its server (ADR-0040).
- A session in a folder that becomes a repository cannot resume after a daemon restart, because its
  recorded tree is not a Git tree. The person starts a new session.
- Tests: `apps/api/src/modules/work-session/checkout-conflict.int.test.ts` ("shared folders without
  Git") and `apps/local-runtime/src/checkout.test.ts`. Tests that use the native guard now run in a
  Git repository.
