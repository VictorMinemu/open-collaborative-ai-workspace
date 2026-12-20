# ADR-0087 · Work Zone prompt identity and queue order

## Status

Proposed. 2026-12-16.

## Context

A shared session can receive changes from several controllers while a runtime disconnects, a turn finishes or an account changes. The API must retain the instruction's original author, prevent conflicting edits and explain delivery attempts without exposing text in audit or session-wide events. [ADR-0086](0086-work-session-participant-grains.md) governs participant rights.

## Decision

### A2 · Separate origin, author and execution

The platform creates a prompt ID once. Keep the original user, any author agent and sponsor or proposing agent, creation time, client kind, requested delivery, originating operation, session and execution device. An editor, controller and executing device have distinct roles. A desktop label alone proves no device. Only a current proof bound to the authenticated organization, person and request can identify an originating device. Consume that proof before session locks in the tenant transaction. Preserve a null origin device for unpaired clients, browsers, agents and unknown historical origins.

A supplied operation ID identifies one intention for its tenant, principal and acting identity. Lock it before the session and verify the verb, exact target and keyed fingerprint of the canonical request, including expected versions. Recheck access and the exact session and prompt parent before acknowledging an identical retry. Different inputs under that ID conflict. Prompt receipts are distinct from device command acknowledgements and usage receipts.

### A3 · Authorize one change against one queue

Lock the session before its prompts, scope every target to the tenant and session and resolve the acting member's current grants. A mutation requests exactly one of a body edit, cancellation, priority change, next-slot change or zero-based move. Compare both the prompt version and session queue revision before writing.

Only the original human author with queue access may edit a waiting instruction. Authorship cannot transfer through an agent, proposal, sponsor or reorder. Preserve attachment ownership, reject slash commands and exclude edits from learning. A dispatch decision, execution grant, account replacement or join can make a returned prompt ineligible even if its dispatch timestamp was cleared. A controller with separate reorder or cancellation rights may still move or remove another author's waiting instruction. DELETE and cancellation by status share that decision. Recheck the original author's authority before sending work.

Reserve one next slot for a waiting prompt. Then compare high, normal and low priority, position, creation timestamp and stable ID in that order. Active and joined turns stay outside the mutable queue. An index move must remain inside its current band. A fresh next-slot request retires the old pin without altering its priority. Competing requests against the same revision cannot both win. An ordinary dispatch or an actual steer consumes its slot. Reconnect alone preserves it.

Use the same order on insertion, reads, restoration and dispatch. Retain protected prior versions and the actor of a user change. Publish changed prompts with one common queue revision per mutation or batch. Keep action hints private to the current viewer. Each subsequent write still requires a fresh decision.

### Attempts and outcomes

Record each transition in the transaction that changes its row. Preserve the existing dispatch action and permission cap, distinguish requested delivery from actual execution mode and attach the matching execution grant ID to the attempt. A joined instruction refers to the executing parent's attempt only within the same organization, session and device. An unknown attempt remains null. Distinguish cancellations, refusals, failures and returns to the queue with bounded categories. Archive and assignment batches retain an individual record per affected prompt.

The audit includes stable IDs, actor, result, time and approved counts and enums. Text, filenames, credentials, proof bytes and raw errors stay out. Audit never charges usage. Replaying a result cannot create a new attempt or a second usage receipt for the same generation.

### Compatible rollout

Accept the complete operation ID, expected version and expected queue revision together. During the caller transition, older unversioned requests still pass through the same scope, authorization and lifecycle decisions. A keyless request is a separate action. It cannot promise retry deduplication or detect the client's stale snapshot. Require the complete envelope only after the coordinated caller update in plan 10-14.

On a stale revision, changed band or ineligible prompt, return a conflict with safe current revision facts. A client must reload, preserve any local draft and obtain a new explicit choice. Never submit conflicted text automatically.

## Consequences

A controller can reconstruct the committed order after a missed event. Serialization per session trades write concurrency for one execution authority. Protected edit history and individual audit events consume storage. Older clients retain a limited transition window and cannot offer full optimistic conflict handling until upgraded.
