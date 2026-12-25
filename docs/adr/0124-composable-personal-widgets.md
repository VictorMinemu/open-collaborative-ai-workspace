# ADR 0124 — Composable widgets and OCW instructions in personal chat

## Status

Proposed. Extends ADR 0123 and supersedes its limit of twelve source points and its review path for unedited text.

## Date

2026-12-25

## Context

People need to explore data, revise drafts and check a decision inside a conversation. A generated interface must respect the current audience and the authority of the underlying action. Agent instructions must stay compatible with upstream runtime updates.

## Decision

Keep the runtime's system prompt under upstream ownership. The channel supplies the OCW extension through the existing per-turn context. It describes OCW, the agent's role and confidentiality, then provides guidance for the tools actually available on this turn. Personal notes stay in structured data. Apply relevant preferences, verify changing facts, honor corrections and look up missing context before asking again. Persist a durable preference only with explicit consent. Distinguish a confirmed save from a proposal. No extra tools become available through this guidance.

Use a bounded declarative vocabulary for the owner's web conversation. One fenced JSON answer is at most 16 KiB. The client accepts a completed pair from the owner and active personal agent. No embedded program, network URL, callback, custom markup or generated tool invocation runs. Local controls cannot accept a request, update a workflow or send a message.

- A panel has at most six series of 48 literal points each. Repeated labels can use unique source headings. Compare aligned series. Compute aggregates from parsed values, keep exact figures available and fall back to a table for incompatible encodings. The simulator applies price and volume changes multiplicatively to total revenue. Fixed costs stay constant. Margin is undefined for zero revenue.
- The viewer's complete inbox supplies request activity, schedules and counts by person. Use creation dates for time filters and the most recent approved deadline for schedules. Keep proposed steps and local checklists separate from actual requests.
- A panel can contain up to ten top-level blocks and sixteen blocks in total. One level of tabs, columns or sections can combine views. Up to eight contiguous revisions can replace or remove top-level blocks by id. Revalidate every result against the original question and sources. Edits, unrelated replies, recipient changes and absent history invalidate that chain. Controls are local to the mounted conversation and compatible block ids.
- The separate internal review path accepts an optional human revision of the exact text. The API rechecks the original proposal, owner, recipient, kind, current turn, policy and retry key. Show the delivered text from the receipt. A changed target requires a fresh review.
- A mail widget holds up to five editable drafts. Prefill only a literal address from the current question. Only a person can open a validated, encoded draft in their chosen mail client or copy its body. No automatic send, connector grant, tracking link or delivery claim is implied.

## Consequences

The runtime can upgrade independently. Instructions reduce disclosure risk but cannot enforce secrecy. Secret storage, access checks, tool filtering and separate audience-scoped context remain mandatory. No vendor prompt copy or new service is required.

Only the original conversation and confirmed platform actions persist. Reloading discards unsent local edits and exploratory state. Opening a mail client shares the selected draft with that application and depends on the device's mail handler. Connectors and third-party reports need their own verifiable data binding before they can supply figures. Persistent applications remain mini apps.
