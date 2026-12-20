# ADR-0092 · Work Zone session usage

## Status

Proposed

## Date

2026-12-16

## Context

A Work Zone session can span several authors, accounts and models. A device
completion may repeat a proxy call, disagree with a signed receipt or arrive
before it. Earlier receipts can predate per-call accounting. The payer can
change between prompts, and the session can change owners.

[ADR-0075](0075-chat-meetings-usage-and-mobile.md) establishes the immutable
ledger and the owner restrictions on attempts. The session needs a cumulative
token indicator and an honest explanation of the viewer's own spend.

## Decision

### A3 · Who sees usage

Return optional `sessionUsage` only in the authenticated session detail.
The Work Session module checks current read access before requesting the
projection from AI Chat and again before returning the response. Use the
existing viewer transaction throughout. Keep usage off session rows, lists,
write responses and both shared and per-user event streams.

Show session readers input and output tokens from recorded execution work.
Cached input and reasoning are subsets. Adding them again would count those
tokens twice. The totals say nothing about the current context window.

Label the separate payer section **Your cost**. Filter the ledger to the
signed-in requester before summing prices. Read attempts under their existing
owner policy. Ownership, device control and administrator access to the
session grant no additional billing visibility. Global reports keep their
own authorization. Return `yourCost: null` when the reader has no attributable
billing evidence. Omit identities, account details, model names, per-person
counts, grants, receipt IDs, price references and mixed-payer amounts.

### Evidence and settlement

Use `ai_usage_records.id` once per receipt. Include `work_zone` and its
session-bound additional invocations. Exclude summaries, ordinary chat,
cancelled attempts and completion echoes. Only `settleAttempt` records a
charge. Additional Work Zone ordinals retain the validated session ID and
use their own attempt ID as their subject. A new dispatch cannot move a
previous receipt.

For older invocations with no session ID, require the same organization,
payer, Work Zone producer, ledger ID and attempt subject. Establish the grant
through the server-issued prompt or the first receipt for the same execution
key and grant. A conflicting grant leaves a gap. Ignore unrelated records
even if their model or time matches. Leave pre-upgrade rows untouched.
Owner-only evidence can recover an old receipt for its payer while other
readers see only the explicitly linked records.

### Coverage and precision

`recorded` describes the visible ledger rows. It makes no claim about
another payer's private coverage. Distinguish empty sessions, aggregate
reports, partial measurements, pending receipts and unavailable evidence.
Only the payer sees the reasons for missing prices, including subscription,
self-hosted, unknown, pending and in-doubt calls. Keep historical coverage
separate from measured calls. Sum measured and estimated USD micros in
separate buckets. A zero is an observed amount. A null bucket has no usable
amount. Keep sums exact through aggregation. Withhold an unsafe bucket and
mark its coverage unavailable. Omit the summary if token counts or their
combined total exceed the safe integer range.

## Consequences

A later authorized detail read can show newly settled evidence without a
new generation or a change to daily charges. Missing evidence cannot trigger
a retry. Older readers can ignore the field and older servers may omit it.
A rollback preserves prior charges and the additional session links.
