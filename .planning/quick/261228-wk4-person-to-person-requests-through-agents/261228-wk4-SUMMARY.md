---
quick_id: 261228-wk4
status: complete
date: 2026-12-29
adr: 0151
migration: 20270111090000_person_requests
---

# Person to person requests through agents

"Ask Guille if…" reaches Guille's agent with who asks and what they want. Guille decides per person: work on it at once,
ask me first (default), or only tell me. The answer goes back to the chat it was asked from.

## Cause

ADR-0122 stored every message as a draft, then as a coordination case whose recipient agent was never told. The card
derived "no action needed" from the kind the model picked, so a request filed as a notice said so.

## What was built

- **contracts** `person-requests.ts`: kinds, trust levels, card and tool shapes, and the rules that read the person's own
  words (`trustStatement`, `choosesLevel`, `tellsToDo`, `saysNo`, `isTheirAnswer`, `theirMessage`).
- **db** `person_requests` (both participants only) and `person_trust` (owner only), RLS and CHECKs, queue
  `person_request.step`.
- **api** `modules/background/person-request-{tool,run,routes}.ts`, `person-trust.ts`; cell route `POST /teammate`; the
  closed tool set of a run; the account and web limits; no steering into a run.
- **openclaw-channel** `ocw_teammate`, one session per request, the request as a data block.
- **web** request card, one chat per person, Settings, Preferences and the organization's maximum.

## Security review

An independent reviewer read the whole diff, and then the fixes twice. Every finding is fixed with a regression test. Two
automated commit reviews (6 findings) are fixed as well. Details in the VERIFICATION file.

## Known limits

- A recipient deactivated between sending and delivery: the sender is not told.
- Two identical writes inside 15 minutes: the second answers `approval_used`.
- A company service that wrongly declares a tool read-only escapes the write approval (existing limit).
- Removing trust stops queued and future runs, not one that is working; Stop does.
- API, web and channel must be deployed together.
- `message_cards_kind_check` already lists `whatsapp` for the onboarding branch (asked by the coordinator). Until that
  branch adds the kind to `AgentCardKind`, two cases of `bootstrap-schema.int.test.ts` that compare both lists fail.
