# ADR-0188: the agent reads the sign-in page, the platform proves the sign-in

- **Status:** Accepted
- **Date:** 2026-12-30
- **Changes:** ADR-0152: who understands the page ("The card asks what the page asks"), and what counts as signed in.
  Its rules on how a value travels, and ADR-0172, stay.

## Context

ADR-0152 had a reader in the browser agent. It sorted every page into nine kinds of step by lists of words, types and
attributes. A page it did not know became `unknown`, and the card had nothing to ask. This happened on a large social
network, on all of its sign-in pages:

- The ways to sign in are `div role="link"`, not buttons, so the list of ways was `unknown`.
- The password field says `autocomplete="new-password"`, so the page was taken for a sign-up.
- The phone page has a hidden decoy password, and a code field that is on the page before any code was sent. The card
  asked for a password without a name and for a code nobody had.

Every fix of the reader would be one more list, and the next site would be the next failure.

The end of a sign-in was wrong too. After the live view was handed back, a page with nothing to ask and a changed cookie
counted as signed in. Sites change their cookies with nobody there, so a session that was none was sealed over a good
one. And a page that showed the same fields again counted as a refusal, although it had only moved a step.

## Decision

**The model judges, the server proves** (the criterion of ADR-0150). There is no list of words, languages, sites or kinds
of page to *understand* a sign-in any more.

### What the agent does

- It takes a snapshot, which holds no value, and describes the card in one call of `ocw_browser_signin`: the fields to
  fill with their kind (`username`, `password`, `code`, `text`), the ways to choose from, the button that sends them, and a
  sentence. All by reference to elements of that snapshot.
- `next` says what comes: `ask`, `approve` (confirm on the phone), `page` (a robot check, a passkey, a QR code, another
  company's window: the live view opens at that point and the card says why), `in`, `blocked` (the site refuses this
  browser: said on the card, not tried again) or `look`.
- After each answer it gets a turn, looks again and describes the next step. The person always has a card: while the
  agent looks, and when it can't go on, the card offers **Look again** and the page itself.

### What the platform does, whatever the model says

- **The elements are checked on the page.** They exist, are visible, are fields or buttons, and are the same ones when the
  answer is written. A form that the page itself marks (the standard `autocomplete` values) as a payment, an address, a
  birth date or a person's name, or that asks for two passwords, is refused, and so is any button where a payment is made.
- **The strictest reading of a field wins.** A field the page masks, or marks as a password or a code, is secret whatever
  the model called it. A text field called a password by the model is one too. Codes are never saved.
- **Three voices, never mixed.** The site's address is the platform's own line. What the page calls a field or a button is
  shown as the page's words, next to the agent's label. The agent's sentence is shown as the agent's. Its words may not
  name another site, in any spelling, nor hide or turn the text around them.
- **Values travel as in ADR-0152:** from the card to the page, only at the `https` origin on the card, in the top document,
  only into a form that sends to its own site. The model never sees one.
- **Signed in is a fact, not an opinion.** When the agent says `in`, the platform opens up to three addresses of the site
  twice: in the person's browser and in a clean one that belongs to nobody. A site that asks the stranger to sign in
  and not the person knows the person. Anything else ends as **unconfirmed**: the card and the agent say so plainly, and
  a good saved session is not replaced.
- **A saved sign-in goes by itself only into one form that is nothing but a sign-in:** user name and password in one
  `<form>` with its own button. It ticks no box. Elsewhere, such as a page that asks only the password or builds its
  fields without a form, the saved one is a tap away on the card.
- A page in the clear (`http:`) is never written by the card. A sign-in there can be proved only where the person typed it
  themselves in the live view.

What is left in code that names words or attributes only refuses other data or makes a field more secret. Missing a word
there never leaves the person without a card.

### What could go wrong, and what stops it

| Risk | Stopped by |
| --- | --- |
| A page tells the agent to ask for a bank password or a card number | A field must exist on this page and may not be one the page marks as other data. The label can't name another site. The address on the card is the platform's, and the page's own words for the field are next to the agent's. |
| A page asks for an identity number in a plain field | Not told apart by code: some banks do sign people in with it. The person sees which site asks and in which words. It is written only there and never saved, unless it is the user name. |
| The agent calls a secret field a plain one | The strictest reading wins. In doubt it is hidden and not saved. |
| "You are in" without being in | The comparison with a clean browser. Otherwise unconfirmed, never sealed over a good session. |
| The page changes between the look and the answer | Nothing is written. The agent looks again. |
| Endless steps | 5 refusals, 15 minutes per step, 60 per sign-in, and the bot's own limits. |

## What it costs

- User name and password on one page: two turns, as before (one asks, one ends). Each further step is one more turn.
- Each answered step counts once towards the bot's daily limit, and each turn has the same 40 browser calls. When the
  limit is reached, the card stays and offers the page.
- Between two steps the person waits for a turn: the model's answer took 4 to 7 seconds with one provider and 20 to 35
  with another, started from a command line, plus the write (1 to 3 seconds) and the start of the turn. The card says
  that the agent is looking, and after a while that it is slow. The proof takes about 2 seconds and at most 12.
- To shorten it: carry the first snapshot in the turn that the answer starts, which saves one round of the model. Not
  built.

## Consequences

- One migration: `browser_signin_requests.end_note` (`unconfirmed`, `blocked`). A card that waited during the upgrade goes
  on in the live view.
- After an unconfirmed sign-in, the saved password is not used by itself and permission in the chat does not cover its
  destinations.
- A site with a single address for its form and its application always ends unconfirmed: there is nothing to compare.
- A refused step is logged with its code and card id, without content.
- `apps/openclaw-channel/src/eval/sign-in` measures the understanding with a real model, on a subscription and only when
  asked. The rules above are tested without a model, on pages with hostile text and shapes.
- A robot check is still never answered, and nothing hides that the browser is automated. A site that refuses it is
  reported as such.
- The browser, `sandboxd`, API, web and OpenClaw images have to be rebuilt together.
