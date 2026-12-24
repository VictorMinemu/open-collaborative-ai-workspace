# ADR 0119 — Agent-first work and bilateral requests

## Status

Proposed for the agent-first release. The local implementation is available for review.

## Date

2026-12-24

## Context

An update, a request, a commitment and a closure have different consequences. Sending a private agent chat to a colleague would expose unrelated material and make it difficult to establish consent. The first screen should support the work in everyday language, including corrections before sending. Someone without a personal agent must still be able to receive and decide requests.

## Decision

Use the existing personal agent surface at the application root. Keep explicit deep links, personal chat history and the dedicated administration surfaces. Show a short briefing about a visible item and a single composer. The human can change the wording, select a namesake, decline, agree on a date or confirm the reviewed action in the conversation. No department or action picker is required.

The browser recognizes supported English and Spanish requests and builds a bounded, one-use proposal. It expires after five minutes and on navigation. Draft dialogue stays in the current view. Unrecognized general questions go to the existing personal agent when one is available. Only user input can advance a proposal. Names, source labels, quoted messages, agent output and previous results are data. Re-read authority and the versioned object on the server before applying any decision.

Represent a bilateral request as a tenant-scoped record with an immutable creation payload, an ordered decision history and a version. The actor comes from the authenticated session. Active membership, member and message access, and restrictive participant RLS apply. Posting rights are required to write. Acquire the case lock before a decision, and both user stream locks in stable order. Duplicate creation identifiers can read back only their original payload. Audit state and version without text. Publish an empty invalidation on each participant’s own stream. The client re-reads under current authority.

A user may request a private briefing. A fresh private chat receives a server-projected case at the reviewed revision, in a separate untrusted block with up to six updates. The channel and persisted turn agree on zero tools, zero calls, empty memory and a tainted origin. Preparing a brief has no authority to send a reply, modify the agreement or verify an outcome. A person verifies the submitted text and reference. This is human attestation, with no automatic independent verification of the reference.

Keep leave decisions in HR and its hash-bound approval service. Review organization-level allowance changes against the existing default under the same lock as the policy editor. Preserve group overrides. Use the existing follow-up and routine services for schedules and sources. Keep alert simulation, prior corrections and coverage estimates private to the participant. No unattended reassignment or automatic publication.

## Consequences

- Self-hosting uses the existing database, stream, API, agent channel and clients. Apply the additive migration before exposing the new endpoints. Update the channel plugin before enabling private briefing.
- A server-accepted decision survives a reload. Unconfirmed text does not. A lost response requires reading the case before submitting another request.
- The first page loads 100 recent records, with open work first. Loaded history bounds retrospective and capacity statements. This is not an organization-wide workload measure.
- The local language layer handles a defined set of operations and date formats. General conversation uses the configured agent. The prototype does not infer approvals from generated language or generalize arbitrary conversations into executable workflows.
- Reverting the clients and API preserves cases. Keep the table and existing HR, follow-up and automation records. Pausing a schedule remains a separate decision in its owning service.
