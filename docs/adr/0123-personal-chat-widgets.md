# ADR 0123 — Personal chat widgets

## Status

Proposed. Extends ADR 0122.

## Date

2026-12-24

## Context

An employee needs to see exactly what would be sent and whom it would reach. Numerical questions need a readable answer with a clear source. Giving generated markup access to the page or letting a generated control call an endpoint would exceed the personal agent's authority.

## Decision

Use two independent paths in the personal agent web conversation.

- The platform renders the current delivery review in the reply. The send button and conversational consent share the review, server reconstruction, permissions, expiry, audit and idempotency checks from ADR 0122. Asking for changes focuses the composer. Success requires a receipt. Earlier turns are transcript history.
- For a read-only answer the model selects a source and views in a single fenced `ocw-widget` JSON object. A strict schema rejects extra fields, unknown operations, oversized inputs and mixed outputs. No scripts, HTML, URLs to fetch, callbacks or tool invocation are part of the format. A fenced example cannot authorize delivery. The web client renders only a completed personal reply paired with its owner's unedited question.
- The `message` source selects up to twelve verbatim label and number pairs from that question. The client parses and checks each selected span, including units. The person may change the presentation locally. The chart is a selection, not proof that the input is complete.
- The `requests` source combines up to three views of the owner's current authorized inbox. Reuse the desk query. Withhold totals while pages are missing or access is unavailable. Resolve a named recipient from the question against active members and count only requests sent by the viewer to that person. Never include notices. Without a name, count incoming and outgoing requests. Summaries and state breakdowns reflect current state. Time windows filter creation instants. Trends count creations in equal intervals ending at the last refresh, over 30 days by default.

## Consequences

Opening a request widget later can show updated counts. Only the recipe persists with the reply. No additional inbox data is sent to the model. These counts do not establish productivity or quality of work. Other clients may show the text representation. Extending the catalog requires a reviewed schema, source resolver and renderer. No database change, new provider or service is required.
