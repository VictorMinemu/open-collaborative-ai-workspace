# ADR-0067 — Explicit approval durations, notifications and reliability

## Status

Accepted for wave 3, group 3.1. Adaptive approval remains a simulation. This decision extends
[ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md),
[ADR-0042](0042-long-running-bot-tasks.md),
[ADR-0060](0060-approvals-notices-and-questions.md) and
[ADR-0062](0062-bootstrap-and-connect.md).

## Date

2026-12-13

## Context

A person may recognize a routine action and want to authorize a bounded repetition. A scheduled task may
also need to run a named tool while nobody is watching. A new recipient, changed account or an instruction
from outside the workspace can change the risk of the same tool. An approving click alone tells us little
about whether the action actually worked. A person should know who is asking, be able to answer from any
of their devices and see what happened afterwards. The report assigns these decisions to H1–H5, H8,
the shadow period of H9, E4 and B6.

## Decision

### Identity and audience

The owning module keeps the decision, the canonical action, the hash and the audit. All existing one-use
calls remain valid. A chat card and an approval review submit the same action hash. Every additional
duration defaults to off at the policy layer. An omitted duration means `once`. Only the requester deciding
their own eligible connector action can select `task`, `hour` or `always`. The first dispatch still consumes
the one-use grant. A later dispatch has its own claim and audit and cannot use the original grant to
override a taint check. No request parameter can name a prior grant to consume.

A named child is attached by the server with `bindSubagentApprovalTurn` before dispatch. Both event ids must
refer to live turns of the same user, agent, conversation and task. The parent determines the message and
thread to which the card belongs. Nested bindings are refused. The child identity and parent event form
part of the action identity. The name comes from this binding, never from cell arguments or a supplied
conversation. Approvals retains its existing fallback for a person who may decide but cannot read the chat.
Phase 07.32 owns creating and stopping children.

### Consent and revocation

1. The same capability resolver, actor, current account, organization and unit policies still apply at use.
   Each applicable always-rule must allow the duration and name the requester as decider. A second, tighter
   rule wins. A member-session floor remains a one-time decision. A policy that only applies to tainted turns
   cannot admit a new reader to a clean personal request.
2. The original action hash covers the exact canonical arguments, user, agent, conversation, tool and source.
   The connector binding also covers the catalog schema and annotations, transport, endpoint, account identity
   and connection epoch, policy versions and personal setting. It contains a digest and no reusable credential.
   An authorization change, reconnect, action change or new audience cannot silently carry the consent over.
3. A task scope requires the same live task before deadline. An hour starts at the decision. Always lasts
   until revoked, subject to every check above. The person can inspect and revoke their permissions in
   Approvals. A row lock serializes use and revocation. A fresh turn may ask again immediately after revocation.
   A refusal takes precedence over a remembered action. Revoking cannot undo work already executed.
4. Personal agents ask by default before sending, deleting, sharing or publishing, including destructive
   annotations. The owner may choose a stricter setting per named tool on its connector sheet. A less
   restrictive choice is offered only for supported actions and never relaxes an organizational rule.
   A colleague cannot spend the owner's selection. All writes use the current version and are audited.
5. A human creating or editing a scheduled `agent_turn` may explicitly select named MCP tools offered to
   that agent. The order is bound to that automation and creator, the schedule and action, and the current
   connector authority. No wildcard, inbound trigger, proposed order or reminder supplies consent. Each claim
   checks the actual delivered run, origin, message, date, user, agent and live permissions. Editing requires
   a fresh selection. A later run cannot use a different automation's order.

### Exclusions shared by all repeat paths

Preapproval requires a supported named operation and inspectable arguments. Unknown executors, destructive
operations, deletions, money movement, shared memory, permission changes, secrets, unrestricted modes and
Work Zone starts are excluded. Outside content, member-session data and session output also exclude reuse.
This includes marks carried by the parent and task. A new recipient or website requires a decision. Proof
for an external destination is deliberately conservative and requires a successful previously approved
call with the **same** action hash on this account. An unaddressed send has no such proof. The server
checks the current tool and the complete arguments even when a schedule or a personal setting selected the
tool. These exclusions never grant a capability that is missing from the live turn.

### Outcomes and the 14-day simulation

A decision is good only after successful execution, with no edit, requester thumbs down or undo. Pending
execution stays unknown. Recording an edit or undo is a hash-bound report by the requester on an applied
action. It revokes matching permission and never calls the external service. Known edits to a reviewed
proposal are recorded on application. A live thumb on the card or its resulting reply is counted once.
Reactions by bots cannot score work.

The owner sees plain counts by action type with a personal-agent filter. The suggestion uses the 95% Wilson
lower bound with fractional evidence. A decision loses half its weight every 30 days and has half weight
if made in less than two seconds. Suggesting fewer checks requires at least 30 cases over at least ten days,
two distinct approvers, eligible work and a lower bound of at least 0.95. It does not change a setting.

Settings exposes aggregate statistics only after both the administrator role and the approval management
permission pass. It groups by action, tool, team agent or Work Zone runtime. Personal agents share a single
label. There is no per-person breakdown at any cohort size. Work Zone rows use visible sessions only. A
failed prompt after approval is the available failure signal there. The interface states that limitation.
No names of people, arguments, prompts, credentials, destinations or session labels are part of the report.

The first recorded simulation starts the observation clock. For each actual tool request the server records
what it would have done. Two failed executions among the last twenty decisions or a negative reaction or undo
on an external send puts that action back under review. A recorded hold survives ageing out of the sample.
The shadow result is never an input to execution. The clock reaching zero has no effect on permissions.
There is no activation, release or automatic relaxation endpoint. A future phase must require an explicit
administrator signature before any such change.

### Reactions

Only current human thumbs reach a later turn of the same audience. They contain the message id, direction
and timestamp. They cannot create a turn, inject text or write memory. The owner-only reader for 07.29
selects live private messages by this agent in this tenant. An agent may use `ocw_react` only through the
Agent Channel on the live requester's message in its own turn, under the normal policy, cap, taint and audit
checks. The server resolves the target. A bot cannot use a reaction to wake another bot.

### Alerts across devices

Each live decider receives a generic waiting notice through the existing notice writer. The action continues
to live in its owning module. Settling the source closes the notices of the original deciders, even when the
audience changes. The narrow database function verifies the tenant, source, link and terminal state or expiry.
It returns only the ids that changed. Realtime, the open desktop app, browser tabs and the service worker
dismiss by notice id. A click opens an authenticated review. There is no lock-screen action.

Web Push is opt-in on a supported secure origin. A person grants browser permission on a click. On iPhone and
iPad the web app must be added to the Home Screen, as described by
[WebKit](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).
The application-server key pair is derived from the installation key with domain separation. The subscription,
including its capability URL, is sealed with tenant, user, session, row and endpoint binding. The application
checks the live identity, notice, decision rights and notification preferences before delivery. Jobs contain
ids only. The pinned `web-push` library builds the encrypted request
([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291), [RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)).
The existing egress guard sends it only to a supported push provider. The payload contains an opaque notice
id and a waiting flag. The relay topic and notification tag coalesce retries. A short, bounded local record
of closed ids suppresses delayed openings. No chat text, person, bot, tool or destination appears on the
lock screen.

## Consequences

- Standing permissions, connector preferences, scheduled selections, child bindings and push subscriptions
  are separate owner-scoped records with tenant isolation. This phase adds one migration and no service.
  API deployments need the new schema and the post-migration policies before enabling the new routes.
- Explicitly opting into a browser relay is optional. Self-hosted workspaces remain functional without
  network access to one. Browser support, operating system settings, connectivity, session expiry and
  provider delivery determine when a background alert appears or disappears. The authoritative inbox
  and the live decision checks do not depend on push. Rotating the installation key requires re-enrollment.
- Exact matching may cause the same destination to need another decision when the message body changes.
  Previously unclassified connector tools stay outside repeat consent. Tool authors cannot self-certify
  eligibility using an annotation.
- This phase adds no bulk approval, automatic authorization, quorum or credential-sharing mechanism.
  Future consumers use the exported duration, attribution and reaction contracts and recheck the live
  intersection at use.
