---
status: resolved
trigger: "Personal conversations give canned answers before the agent has a chance to draft or help."
created: 2026-12-24
updated: 2026-12-24
---

## Evidence

The active home and embedded composer offered new requests to the browser dialogue before sending them to the agent. The private preparation view also rendered a fixed reply for each deadline class. This diagnosis applies to the agent-first staging branch. The stable endpoint did not expose the coordination routes.

## Resolution

Ordinary turns and edits go to the personal chat. The control plane reconstructs the latest agent draft on approval and attributes one delivery to both principals. Foreground model preparation requires separate consent and checks the exact approved window. Offline checks stay provider-free. See ADR 0122.

## Verification

- Red tests covered unsupported workflow proposals and missing validation of conditional audiences and unfilled placeholders. Focused contract, web, channel and API checks ran locally.
- A disposable browser exercise used a mobile sender and a desktop recipient with synthetic identities, real PostgreSQL and Redis. A test channel client passed the mapped personal prompt to a ChatGPT-authenticated Codex session and posted the generated text via the Agent Channel API. No employee credentials were imported into the fixture.
- The first notice and its conversational edit produced zero deliveries before authorization. The approved wording arrived unchanged. A second confirmation after reload did not duplicate it. A separate request triggered a restricted private briefing after consent. The sender could not read it. The request remained unaccepted.
- This exercise did not run the installed OpenClaw container or make live workspace deliveries. Smaller local model trials produced malformed proposals. Review support depends on the model and invalid formats are never treated as authority.
