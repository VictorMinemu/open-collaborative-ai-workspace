# Quick Task 261228-wk4: person to person requests through agents, with per-person trust - Context

**Gathered:** 2026-12-28 · **Status:** Ready for planning · **ADR:** 0151 · **Migration:** 20270111090000

<domain>
## Task Boundary

A person asks their agent to ask, request or tell a colleague something. The colleague's agent receives it, does it
when the colleague trusts that person (or after one tap), and the answer comes back to the chat it was asked from.
Out: approvals given by chat for the person's own agent (ADR-0150), chat titles and archive (0156), messages to people
outside the organization.

</domain>

<decisions>
## Implementation Decisions

### Record
- One request is one coordination case (ADR-0119) with a 1:1 `person_requests` relay row. New case kind `question`,
  new decision `answer`, new final state `answered`.
### Trust
- Per owner x person, by user id: `always`, `ask` (default), `notify`. Set by chat, card or Settings. Never by content.
  The organization's `personMessages` bot policy is the maximum.
### Automatic run
- Own trigger and origin `person_request`, own session per request, always tainted, closed tool set, no memory, no
  onward messages. Writes raise the existing exact-action approval card to the recipient.
### Return
- The API posts the answer in the asking chat. It starts no turn. An answer that used an account the sender cannot use
  waits for one tap.

### Claude's Discretion
- Names, limits, copy and card layout.

</decisions>

<canonical_refs>
## Canonical References

- docs/adr/0027, 0060, 0062, 0068, 0119, 0122, 0129, 0141
- docs/adr/0151-messages-between-people-through-their-agents.md

</canonical_refs>
