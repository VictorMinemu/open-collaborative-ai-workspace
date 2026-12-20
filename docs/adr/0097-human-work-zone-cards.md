# ADR-0097 · Human Work Zone launch and result cards

## Status

Proposed for Phase 12. This decision extends [ADR-0020](0020-agent-personas-and-agent-cards.md) and preserves the existing agent card contract.

## Date

2026-12-16

## Context

A person can propose work from a channel, a thread or an AI chat. The device owner may need to approve the host. That decision confers no authority to inspect the proposed task, assume the requester's identity or publish a card. The person, the machine and the system notice have different responsibilities. A legacy client still needs a readable message.

## Decision

Work Session stores a private review under the organization, requester and operation. A reservation fixes the session ID, review ID, revision and deadline. It expires after ten minutes or at the earlier host admission deadline. A retry retains the original deadline. The server binds the approved source and root, source revision, project, device, live host generation, runtime, settings, people and permitted actions to the exact final input. The binding includes the original client and any verified origin device. An unpaired client supplies no device identity. Neither a posted device ID nor the execution host establishes the origin.

Seal the task and final edited summary using the existing private-input encryption primitives and a purpose-specific key. Authenticate the reservation, owner and fingerprint with the ciphertext. Keep the plaintext out of card rows, notifications, audit, jobs and shared streams. Only the original requester may lock and load the review. Recompute source and destination authority, host availability and the fingerprint on reuse. A changed request requires a new operation. A stale or rejected review, expiration or consumption clears the protected input and retains the fingerprint and terminal state. Tenant maintenance may clear expired records in bounded batches and receives only the count.

The requester confirms the exact review explicitly. If admission is necessary, the host decides on the existing private admission. Promotion resumes under the stored requester and original client. Consume the review only inside the transaction creating the reserved session, first prompt and notice. Revalidate the private input before use. Any activation failure rolls back the whole transaction. An already consumed review cannot release the payload again. A retry may return the authorized existing session through the session service.

Chat resolves current posting authority and allocates the sequence in the same transaction. Only two resource-specific database operations can create a platform notice and its binding.

- `app.post_work_launch` requires a consumed review in the current transaction, its human initiator, the reserved session, matching host and destination, and a live source. It freezes the approved readers and their permission ceilings.
- `app.post_work_result` requires the current publisher and a visible, matching session artifact revision. An AI result also requires the active launch message and generation in that same AI chat. Each operation and artifact revision can produce only one result.

Both issue a new system message with the fixed body “Work Zone update” and a fresh generation. Chat remains responsible for reply counts and stream delivery. The binding stores the initiator separately. A bare notice, an existing human message and an agent-authored card cannot acquire this authority. Ordinary `message_cards` still require an agent and preserve their original update rules. The presentation may use the existing Work Zone and artifact shapes only after resolving both the current conversation reader and the underlying resource.

A launch reader must retain current destination access and fit the immutable source ceiling. This restriction also applies to creators, device owners and administrators. An absent reader or unfinished binding on a reserved session denies access. The consuming requester can create the session in the same transaction. AI grants carry a generation, so restoring a grant cannot recover a prior reader's authority. Source checks in the owning modules remain necessary. Origin-specific follow receipts refer to the exact active subscription epoch and launch generation. Revocation invalidates the receipt.

A tenant worker may advance only a known, live message and generation at its exact current version. A successful change increments the version and uses a closed status vocabulary. Tombstoning a notice or its root retires the binding and invalidates linked AI results. The session and its historical reader ceiling remain in force. Expiration or deletion of the underlying artifact independently removes its availability. No card grants download access.

## Consequences

Older clients see the fixed notice. Newer clients must use viewer-specific projections, handle missing or retired bindings and refresh after a version change. Work Session and Chat must coordinate activation in one database transaction. The admission and maintenance callers must invoke the review lifecycle, including periodic expiry, without exposing sealed input. Device consent, review consent, final dispatch checks and current artifact authorization remain separate decisions.
