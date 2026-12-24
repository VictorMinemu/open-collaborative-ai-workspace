# ADR 0122 — Personal agent drafts and confirmed delivery

## Status

Proposed. Updates the draft review path of ADR 0120 and foreground preparation in ADR 0121. Retains the permission, approval and offline limits of ADRs 0119–0121.

## Date

2026-12-24

## Context

The personal composer previously matched new requests against a browser grammar before the model could see them. A short command could produce an immediate canned answer, whereas a paraphrase reached the agent. The recipient saw a stock draft based on a deadline category.

## Decision

Route ordinary conversation, including edits, through the existing personal chat. Use its configured model, conversation history and streaming UI. The model can prepare a complete colleague-facing message or suggest a supported operation. Keep service receipts, consent, source access, explicit decisions about the visible case and structured reviews under platform control. Make a failure visible. Never delay a response for effect.

A message draft ends in one visible line naming the intended person and distinguishing a notice from a request. The composer resolves an unambiguous active member and displays the full name and pending status. A human can continue writing to the agent or explicitly authorize delivery. The confirmation calls the control plane with the exact displayed details and the immutable agent message ID. Model text is never passed to a pending approval callback.

The API reads the originating conversation and latest two messages under the tenant and checks both principals, ownership, turn completion, recency, attribution and the absence of untrusted context. It reconstructs the draft, checks the recipient and compares the approved details. The agent message ID is the idempotency key. The audit records the human and agent. Only the sender receives the correlation key. A notice cannot create an obligation. The recipient retains their own decision.

Keep the existing provider-free preparation window for offline deadline checks. A separate affirmative response authorizes model use in the open personal agent tab for up to three eligible requests in that window. Revalidate the window, owner, agent and pending revision when opening each private briefing. Reuse the existing case-specific conversation on concurrent starts. No tools, automatic response, acceptance or chargeable offline execution. Revocation stops further preparation. Already created chats remain private.

## Consequences

No schema migration, new model provider, external messaging capability or standing permission is introduced. Model quality and latency depend on the selected model. Ambiguous names and unsupported drafts require clarification. A foreground grant does not survive a reload. A receipt is evidence of delivery into the internal inbox only. Install matching API, web and OpenClaw channel builds together.
