# ADR-0172: a sign-in card asked for again comes again

- **Status:** Accepted
- **Date:** 2026-12-29
- **Changes:** ADR-0152 ("one card per sign-in, updated in place") for a bot that asks again. The rest stays.

## Context

A page had at most one live sign-in request. While one waited, every later `ocw_browser_signin` on that page answered
`signin_pending` for up to 15 minutes. In production a bot asked for a sign-in at one site, the person did not answer, and
the bot went on to another site on the same page and asked there three times. No card was posted. The refusal's sentence
said that a card was already waiting, so the bot repeated that, and the person had nothing to answer: the only card was
further up in the chat and for the first site.

Signing in by hand in the live view had a gap of the same kind. A page that holds the person's session for one site is
locked to it. Only the card's answers let that lock move to the site they signed in to next, so a sign-in done by hand on
another site was not kept and its card went on waiting.

## Decision

- **Asking again brings a card.** When the page is at another site, or the request comes from a later turn, the waiting
  request ends and a new one is posted at the end of the chat with what the page asks now. The old card says that the bot
  asked again and points to the newer one. No turn is started for it.
- **What was typed is kept.** Once the person has answered a step, the new request goes on from that step: same session,
  same hosts and the same 60-minute limit. The draft is sealed again for the new request.
- **Nothing moves under the person's hands.** While an answer is being sent, or while they sign in on the page, the bot
  still gets `signin_pending`. Its sentence no longer claims that a card is visible, and says how to bring it back.
- **The same turn has one card.** Asking again at the same site only refreshes the step when the page changed. Skipping or
  letting a card expire still counts for that site in that turn, and not for another site.
- **By hand counts too.** The lock may also move after a sign-in done by hand, under two conditions. The person had
  approved that the bot goes to that site, and that was its last approved visit. And they typed on the page past the lock while the sign-in waited (looking
  around or clicking is not enough). The browser agent decides this, because it holds the lock. Anywhere else nothing is
  kept and the card goes on waiting, however often they hand the page back.

## Consequences

- A person who overlooks a card gets another one by asking for it.
- `browser.signin_decided` has the outcome `moved` for a request that another one replaced.
- A chat can show several ended cards for one page. Only the last one can be answered.
- No migration and no contract change. The browser image has to be rebuilt for the change to signing in by hand.
