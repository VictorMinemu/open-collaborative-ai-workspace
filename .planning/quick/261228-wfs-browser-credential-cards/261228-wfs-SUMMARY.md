---
quick_id: 261228-wfs
status: complete
date: 2026-12-29
adr: ADR-0152
migration: 20270112090000_browser_signin_cards
---

# Summary: the agent's browser asks for sign-ins in a card, and keeps them

## What was wrong

Four causes, all reproduced: a session belonged to one exact host; the export dropped IndexedDB and the site's other hosts;
a session ended with its shortest cookie; state was sealed only after some calls, and a restarted browser reopened signed
out and then overwrote the good state. And the only way to sign in was the live view.

## What was built

- A reader and writer of sign-in forms in the browser agent; one card that follows the page step by step.
- A sealed draft, then the person's saved sign-in per exact origin, used by itself only by the bots they signed in with.
- Sessions per person × site × bot with the whole browser state, sealed on success, per call, on close and every minute.
- `ocw_browser_signin` answers `signed_in`, `posted` or `no_form`; the bot never tells the person to log in.
- A local test site, a real-Chromium test that kills the browser twice, and a sentinel sweep.

## Deviations from the plan

- `auto_use` became `auto_agent_ids`: automatic use is per bot, not for every bot of the person.
- `browser_contexts.asked_host` was added, so a sign-in counts only where the bot was sent, was signed in or the person typed.
- With an identity provider in the session, a page, frame or file outside the site is kept from the bot.
- The three sign-in e2e specs also had a stale harness: the fake cell never reported its turns done (ADR-0069).

- After the merge, a gap in the crossing with ADR-0150: "never type a password" was only advice to the model. It is now a
  refusal (`secret_field`), before any record and again on the live page.

## Reviews

Four independent rounds plus the automatic review of each commit. All findings above LOW were fixed, each with a test
where one could be written; what stays is in the ADR's known limits. The last round found that one press could type a whole
password as a chord. Its four findings were fixed; since then those fixes had only
tests and the automatic review, whose last two findings (clicks on a list inside a frame or under the pointer) are known limits.
