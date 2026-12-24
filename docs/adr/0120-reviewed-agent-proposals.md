# ADR 0120 — Reviewed proposals and private preparation in the personal agent

## Status

Proposed for the agent-first release. Local implementation available for review.

## Date

2026-12-24

## Context

A member should be able to state a problem in ordinary language. Colleagues need to know which facts are shared, which request they would agree to and what still needs checking. An assistant can hallucinate dates, misread an update as a request or mistake text in a file for an instruction. Sending an entire private conversation to another agent would also expose unrelated material.

## Decision

Extend [ADR 0119](0119-agent-first-coordination.md) with four bounded capabilities in the existing web client, API and Agent Channel. Reuse the configured model and the existing authority for each operation. Keep ordinary chat and the dedicated administration surfaces available.

1. For a direct personal turn, the channel can give the model a small bilingual grammar for a final draft line. The web client recognizes a single terminal proposal from the selected agent after the current member's message in the same conversation. Ignore partial, edited, quoted, threaded, attached, deleted or stale replies. A member can ask to review or discard the draft. The normal flow resolves the person, validates inputs and asks for a separate confirmation. Generated text never answers a pending question or confers an approval. The prompt helps with wording. Server authorization, attribution and version checks enforce authority.
2. After explicit consent, the active home view may start a private brief for up to three new requests over 30 minutes. Stop on revocation, expiry, navigation or an explicit stop. Each eligible request is for this viewer, pending and at its initial version. An informational notice never consumes the budget. Concurrent opens for the same owner, agent, case and version share the existing chat creation key and server-selected initial message identifier. Recheck access and version on retries. Record preparation on creation. A private brief uses the existing restricted turn with no tools or memory. No commitment or reply follows from preparation. A granted window is local to the view. Multiple windows are independent.
3. An explicitly requested source watch reads the existing search service under the viewer's grants. Retain up to three recent results on screen, excluding direct messages. Display source, excerpt, age and uncertainty. Suppress matches after a failed refresh. Show possible date conflicts separately from the model's interpretation. Never treat matched text as an instruction or append it to an outgoing draft. Persistent watches and scheduled work continue through their existing services.
4. Workspace procedures are existing organization-wide record templates with the reserved display prefix `OCW · `. Require template management authority, preview the audience and steps, then publish with the version checked by the template service. For a run, display the selected version and ask for a person. Re-read the template before sending the reviewed request. An approved alternative remains visible alongside the original request and evidence through closure.

## Consequences

No new model dependency, service, database migration or standing delegation is added by these four capabilities. The browser holds unsent proposals and foreground grants. A model can miss a request or supply a plausible but wrong fact. People check proposals and verify the submitted evidence. Search matches reflect the most recent successful query and can change at the next refresh. A watch is neither exhaustive nor continuous when the view is closed.

The procedure library shares the template namespace. A renamed template can leave the library. A simultaneous duplicate can create an ambiguous name, in which case lookup requires disambiguation. Sending a request preserves a snapshot of the reviewed wording. Template revalidation and request creation are separate API calls, so an intervening edit cannot change the text already reviewed. This does not implement atomic cross-service workflow revisioning.

The earlier coordination migration remains a prerequisite for environments that do not yet have it. Roll back compatible web, channel and API builds together. Preserve case history, template versions and audit records.
