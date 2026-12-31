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

- **The elements are checked on the page.** They exist, are visible and are fields, buttons, links or choices (`radio`,
  `option`, `tab`, menu items), by their tag or their role. A form that the page itself marks (the standard `autocomplete`
  values) as a payment, an address, a birth date or a person's name, or that asks for two passwords, is refused, and so
  is any button where a payment is made. A plain box that only a script makes clickable is no button: the person presses
  it in the live view.
- **What goes with a form is read in one place, and every check asks it**: its controls as the browser lists them, image
  buttons, what lies in components and shadow roots (the agent hands over the closed ones), what a slot shows, and the
  parts of a form in a table. The field of a component goes with the form around it. A press counts as everything it may
  set off: what the button holds, what it lies in, and what a label names. The proof reads closed shadow roots too. A form
  that can't be checked is not sent, and a component that may send it besides the button makes a saved password wait for
  the person.
- **A secret of the card leaves for no other site when a page is sent there.** A check of the page can't know where a
  copy of a password lies, so the browser itself looks at every page and frame that is about to open and stops one that
  takes a password or a code to another site than the one it was given for: in its address, its body, or the address it
  comes from. The card then says that this form sends it elsewhere. A password or code short enough to be in many an
  address by chance counts only as a whole value. One that is by chance a whole value on the way back from another
  company stops it too, and a new code gets past. No window loads another site meanwhile: this page opens its address
  instead, without what follows its #. What is too long to read does not leave. An address or a text of the bot's own is
  never stopped for a secret in it: that would tell it that its guess was right. So a password the bot had already
  written itself is not stopped either. What the person sends by hand is theirs. This is for forms and links. It is no
  wall against the site itself: its own script can always send what was typed there (a request, a page made ready in
  advance, a frame that is already open, a copy taken apart), and honest sites do so with their sign-in service. The
  person trusts the address on the card with it. The name to sign in with may go along: that is how a site hands
  somebody over to another company.
- **A box without a name beside an empty hidden field is taken for a robot check**, whatever its words say. The person does
  that step in the live view.
- **Nothing that is or holds a frame is ever pressed**, nor what calls itself a robot check. What is inside a frame is
  somebody else's: a robot check, a payment, a window that asks for permissions.
- **All of it is checked again right before the press**, with the pointer already there: the same element with the same
  role and the same words (a countdown in them may differ), no payment, no other data in the form, the same places it
  sends to. A page can change while the person writes. If it did before the answer was written, nothing is written. If it
  did after, the answer stays on the page **not sent**, the card says so, and the person finishes in the live view. When
  the agent names no button, it is the one that Enter presses, and the card shows it.
- **A form with a robot check nobody answered is not sent** (ADR-0152's rule, kept). The check is known by its shape: a
  visible frame, or a box nobody ticked, with an empty hidden answer next to it. Such a box is never ticked as "stay signed
  in" either. A mark that floats over the page asks nothing. A check that answers itself within two seconds lets the form
  go. Otherwise it is the person's, in the live view. So is a button that sleeps until the check is answered: it was not
  pressed, and the card says so. A check drawn as a plain button, alone with a hidden answer of its own, is never pressed.
- **An answer that was not sent is neither accepted nor refused.** The same question again says nothing about it. When the
  person sends it themselves and the agent reads that the site refused it, that is a refusal like any other. The next
  password they type replaces it, so the one that is saved is the one that worked.
- **A choice sends nothing to another site either.** While an earlier answer is still in the page, the address of its form
  is checked as when the answer went in.
- **The strictest reading of a field wins.** A field the page masks, or marks as a password or a code, is secret whatever
  the model called it. A text field called a password by the model is one too. Codes are never saved.
- **Three voices, never mixed.** The site's address is the platform's own line. What the page calls a field or a button is
  shown as the page's words, next to the agent's label. The agent's sentence is shown as the agent's. Its words may not
  name another site, in any spelling, nor hide or turn the text around them.
- **Values travel as in ADR-0152:** from the card to the page, only at the `https` origin on the card, in the top document,
  only into a form that sends to its own site. The model never sees one.
- **The user name is the only answer the agent may read back.** Any other one is hidden if the page repeats it, and so is
  a user name that is a card's number by its own arithmetic (length and check digit). That one is not saved either.
- **At another company's address the agent reads only a page that asks for a sign-in now**, before and after an answer went
  in, the first time too. Its own site is the one it was locked to, or else the one the person was first asked on (or
  given the page on) and the address the agent had come to it by. When the page moved to another site under their hands, it
  is only what belongs to both. When the first card is already at
  the provider, the person was asked for that very site and the card says so, as if the agent had been told to sign in
  there. A provider's step that asks nothing (a number to tap on the phone, a list of accounts) is for the
  live view: with the person's answer in, the provider's other pages are open too, and a link can choose which one comes.
- **Somebody has to sign in.** An answer on the card, a saved sign-in of the person's, typing in the live view, or having
  had the page and given it back. Without one of these, `in` is refused, however well the page would prove. A link in a
  message can bring the browser into its writer's own account, and that must never be kept as the person's.
- **Signed in is a fact, not an opinion.** When the agent says `in`, the platform opens a few addresses of the site twice: in
  the person's browser and in a clean one that belongs to nobody. An address counts only if the person's browser **stays**
  on it, down to its `?` and `#`, and is not asked to sign in, and the stranger is asked there or sent to a page of this
  same sign-in. Two browsers that look different prove nothing: a site that locked the account sends the person, and only
  them, to a page that asks nothing. An address the person was sent to does not count, nor one that shows the same as
  another. Anything else ends as **unconfirmed**: the card and the agent say so plainly, and a good saved session is not
  replaced.
- **Opening an address can do something**, such as signing the visitor in as somebody else, or out. The person's browser
  opens the site's front page and the page that asked. Only if that settles nothing does it open one of the last two the
  agent had opened before, and only one where the clean browser was asked to sign in: a link that signs in whoever opens it
  never gets there. That page has to hold twice, so one that ends the session proves nothing. Some sites start over when their sign-in page is
  opened, which signs the person out: the front page has to hold again after it, so a dead session is never kept as a good
  one. The agent names no address
  for this, and none is opened with what followed its `?`, where one-use links carry their key.
- **A saved sign-in goes by itself only into one form that is nothing but a sign-in:** user name and password in one
  `<form>` with a single button that sends it. It ticks no box. Elsewhere, such as a page that asks only the password,
  has two buttons or builds its fields without a form, the saved one is a tap away on the card.
- **A saved sign-in that goes in is no longer used by itself until it worked.** The proof gives it back, and so does an
  answer that never reached the page. A site does not always say in words that it refused a password, and a second try
  nobody asked for may lock the account.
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
| A link signs the browser into somebody else's account | Without an answer, typing or a hand-back of the person's, nothing is kept. |
| The page changes between the look and the answer | Nothing is written. The agent looks again. |
| "Sign in" becomes "Pay" while the person writes | Checked again under the pointer. The answer is not sent and the person finishes on the page. |
| The agent points at a robot check, a payment window or a permission as "the button" | Only buttons, links and choices without a frame are pressed. |
| Endless steps | 5 refusals, 15 minutes per step, 60 per sign-in, and the bot's own limits. |

## What it costs

- User name and password on one page: two turns, as before (one asks, one ends). Each further step is one more turn.
- Each answered step counts once towards the bot's daily limit, and each turn has the same 40 browser calls. When the
  limit is reached, the card stays and offers the page.
- Between two steps the person waits for a turn: the model's answer took 4 to 7 seconds with one provider and 20 to 35
  with another, started from a command line, plus the write (1 to 3 seconds) and the start of the turn. The card says
  that the agent is looking, and after a while that it is slow. The proof takes 4 to 8 seconds and at most 25.
- To shorten it: carry the first snapshot in the turn that the answer starts, which saves one round of the model. Not
  built.

## Consequences

- One migration: `browser_signin_requests.end_note` (`unconfirmed`, `blocked`). A card that waited during the upgrade goes
  on in the live view.
- After an unconfirmed sign-in, the saved password is not used by itself and permission in the chat does not cover its
  destinations.
- More sign-ins end unconfirmed than with a looser proof: a site with a single address for its form and its application,
  one that shows its front page to everybody when the agent opened no other page before, one that sends members on from
  every address tried. The tool asks the agent to open the page it needs before the sign-in page, which is the best proof.
- What the proof can't tell: a site that shows its notice ("account locked", "confirm it on your phone") **in place** of one
  page only, without a field, while it asks a stranger to sign in there. That includes one that sends every other address to
  its front page and shows the notice there, because many sites send members home from any address the same way. The site
  took the password in that case, so what is kept is the person's, for an account that is locked. A notice shown in place
  of every page is told apart when two addresses show the same words. One with other words on each page is not, nor
  one after a sign-in at another company that leaves the person on the front page, where there is nothing to compare.
- A site whose sign-in page signs out whoever opens it ends unconfirmed, and the person is signed out there. Leaving that
  page closed would let a notice shown in place of every page pass for a sign-in, which is worse.
- A robot check drawn as a plain button is not pressed, but a form that has one is sent: a passkey button looks the same.
  The site says no, and the person goes on in the live view.
- A box to tick, or a button, that is alone with an empty hidden field is taken for a robot check: the person finishes in
  the live view.
- A sign-out link the agent had opened before may be opened again in the person's browser, when the front page settles
  nothing. The sign-in then ends unconfirmed and the person signs in again. Nobody gets in by it.
- Between the last check of the button and the press there are a few milliseconds. A page made for it can move a window
  under the pointer in that time, as on any browser.
- Another company's button drawn in a frame, with an empty hidden answer of its own beside it, looks like a robot check:
  that form is sent by the person, in the live view.
- What "somebody has to sign in" can't tell: a hostile page that signs the browser into another account **and** gets the
  person to answer a card on that site. The card names the site, and the live view shows whose account it is.
- A sign-in with a QR code alone needs the page handed back in the live view: nobody typed anything on the card.
- A refused step is logged with its code and card id, without content.
- `apps/openclaw-channel/src/eval/sign-in` measures the understanding with a real model, on a subscription and only when
  asked. The rules above are tested without a model, on pages with hostile text and shapes.
- A robot check is still never answered, and nothing hides that the browser is automated. A site that refuses it is
  reported as such.
- The browser, `sandboxd`, API, web and OpenClaw images have to be rebuilt together.
