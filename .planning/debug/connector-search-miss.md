---
status: resolved
trigger: "A connector search reports no connectors after multiple successful reads."
created: 2026-12-23
updated: 2026-12-23
---

## Reproduction

Start a private task with two connected services. On its next turn, search for a
phrase absent from their tools. The API correctly returned zero matches. OpenClaw
rendered the same message as for an empty unfiltered list. The same happened
with a stale connector id or an unknown exact tool. Five regression cases failed
before the change. The reported staging calls have not been independently traced.

## Resolution

Keep filtered results separate from availability. Return bounded hints from the
same authorized query and suggest listing without filters, including with an
older API. Keep the original empty state for an unfiltered empty list. Record
whether filters were used and the hint count, without recording search terms.
Exercise a miss, an unfiltered listing and successful calls to both services on
the same task turn. Check that a later connection and an ungranted server stay hidden.
