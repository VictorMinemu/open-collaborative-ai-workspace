# ADR-0152: the agent's browser asks for sign-ins in a card, and keeps them

- **Status:** Accepted
- **Date:** 2026-12-29
- **Changes:** ADR-0029 (sealed member sessions, P-09, the sign-in card, the D-13 site lock) where stated below. The rest
  of ADR-0029 stays. The Work Zone browser (ADR-0035) is not changed.

## Context

When a bot's page needed an account, the person had to open the live view, type there and hand back. People read this as
"go and log in yourself". What they did often did not last either. Four causes:

1. A session belonged to one exact host. Real sites sign in at `id.site.com` and work at `app.site.com`, so the state
   sealed at one was never found at the other.
2. The export kept only cookies of that host and dropped IndexedDB, where many sites keep their token.
3. A session ended with its **shortest** cookie. A two-hour helper cookie ended a 30-day sign-in.
4. State was sealed only after some calls. A container restart lost what the site renewed in between. After a restart the
   page was reopened signed out, and the next seal then replaced the good state.

## Decision

### The card asks what the page asks

- A reader in the browser agent (`infra/sandbox/browser/signin-form.mjs`) describes the page's top document as one
  **step**: `credentials`, `identifier`, `password`, `code`, `choice`, `approval`, `captcha`, `unknown` or `none`, with
  its fields, options, error and hint. The bot never gets a step. It gets `signed_in`, `posted` or `no_form`.
- One card per sign-in, updated in place. Each answer moves it to what the page asks next: a code, a method, a second
  password, a phone approval, or the same step with the site's own reason after a refusal.
- The card's payload, which every reader of the chat gets, holds the step's number and kind only. Its content is read from
  `GET /browser/sign-in-requests/:messageId`, which exists only for the person asked (404 to everyone else, admins
  included), and only from their own browser session.
- A phone approval is watched every 5 seconds and moves on by itself.
- The live view stays for what a card can't ask: a captcha, a page the reader doesn't understand, a page without HTTPS, and
  after five refusals. **Captchas are never automated.** It is also always offered as the other way.
- 15 minutes per step, 60 minutes per sign-in.

### How a value travels

- Card field → one direct `POST` (never a query, mutation, cache or retry) → API → `sandboxd` → page. A value is never in
  a chat, prompt, snapshot, screenshot, log, span, audit row, job or answer. The browser agent also scrubs what was typed
  from what it later reads on that page.
- **Written only at the address the card shows.** The card names the step's own origin, also when the site sent the sign-in
  to another address, and says so. The API binds an answer to the step's number and origin. The agent compares
  `location.origin` and `https:` **in the same synchronous call that sets the value**, in the top document only, never in a
  frame. A form that posts to `http:` or to another site is refused.
- While a sign-in is written, every other call of the bot on that page is refused, and the live view shows no frames of it
  to anyone else.
- Before the first value goes in, the page is tied to a `pending` session of that person, so it is private from then on. A
  sign-in that ends without success after something was typed closes the page and deletes that row (database trigger).
- **A sign-in counts only where it was meant to end**: on the site the bot was sent to, the one the page was signed in to,
  or one where the person typed. If the page ends anywhere else, nothing is sealed and the card asks the person to look at
  it in the live view. A page with no form and no sign of being signed in is `unknown`, never a success.

### Not through the chat

- **The bot can't type a password or a code.** `ocw_browser_act` answers `secret_field` for `type`, and for `press` with
  anything but a moving key, in a password field (shown or not), a one-time code field or anything the page masks. The API refuses it
  before the approval, so what the bot wanted to type is on no card and in no record, and the browser agent refuses it
  again on the live page: for the field it names, and for the one that has the focus right before the keys are sent,
  which a page may have moved, may keep in a closed shadow root, or may hold in a frame (always refused).
  A press is one key with its modifiers, so no chord can walk into the next field. A list that asks for one character of
  a password counts as one. A field that shows what is typed is judged by its words, so an unusual label can escape it.
  All of it holds when the person wrote the password in the chat themselves: the bot is told to ask with the card.
- **Words in the chat (ADR-0150) never answer this card.** A sign-in is not an approval request, `ocw_browser_signin` takes
  no permission from a message, and `ocw_approval_answer` does not see it. A saved sign-in goes to another bot only by a tap
  on it.

### Saved sign-ins

- With **Save it for next time** on (the default, visible on the card), an accepted username and password go to that
  person's saved sign-ins (`signin_profiles`) for that **exact origin**. Until the site accepts them they are a sealed draft
  that ends with the request. **Codes are never saved.**
- A saved sign-in is used by itself in that person's private turns, at that exact origin, **only by a bot they already
  signed in with there** (`auto_agent_ids`). Another bot of theirs offers it on the card, and picking it adds that bot. The
  card then asks only for what is missing. The site's refusal empties the list at once, so an old password is never tried
  twice, and a password the site refused is never saved.
- Sign-ins added by hand, or saved before this change, are offered on the card by name. Sign-ins shared by someone else are
  never used or offered here.
- **No password confirmation** is asked to save or use what the person has just typed. The confirmation proves that the
  person is there, and typing the site's own password in a private card does. Replacing, sharing and removing one in
  Settings still ask for it.
- "Stay signed in?" and "trust this device?" are answered yes only when saving is on and the page matches strict patterns. A
  question about who the person is is never answered for them.

### Browser state

- A session belongs to the person × **site** × bot. The site is the registrable domain from the Public Suffix List, private
  section included, so `a.github.io` and `b.github.io` are two sites. IP addresses, single labels and other ports stay exact.
- **P-09 changes.** The state holds the cookies, localStorage and IndexedDB of the site's hosts and of at most three
  **linked hosts**: exact hosts outside the site where the person typed during this sign-in (an identity provider). Without
  those cookies the site's renewal through the provider asks for a full sign-in. A linked host is for state and for
  redirects a page makes. The bot can't open one without the cross-site approval, and an act anywhere under one counts as
  an act with the person's account. While a session has linked hosts, a page the site itself sends out of its domain is
  not shown to the bot (no text, title or screenshot), because the provider's cookies are good on all its hosts. Neither is
  a frame in a screenshot, nor a file that came through that provider (fetched with those cookies on its way, or asked for
  by one of its pages) or whose way is not known. In the live view the person may also go
  through a provider by hand: the lock lets through `https:` pages reached within a minute of their own input, and those
  they already passed.
- **Expiry changes.** A session lasts the organization's maximum (30 days by default) from the sign-in. When the site ends
  it earlier, the saved sign-in renews it.
- It is sealed on success, after every signed-in call, on close, and every 60 seconds while a page is open. An export that
  started earlier never replaces a later one.
- When the browser restarts, the page is reopened **with that very session**, under the same audience rule. One that can't
  be loaded any more ends the page, and the next open starts a clean one. It is never reopened signed out under it.
- After a new sign-in, the other open pages of the same session close, so none seals the old state over the new one.

### What the site lock now covers

The D-13 lock covers the session's site instead of one host. This is wider on purpose: `Domain=` cookies already reach every
subdomain, one product is commonly spread over several, and asking for approval between `id.` and `app.` broke sign-ins. The
private section of the suffix list keeps tenants of shared hosting apart. An approval opens the approved host only, for that
visit only. A page opened signed out in a turn with member data keeps the narrower host already recorded.

## Consequences

- Nobody has to leave the chat to sign in, and a normal expiry costs at most one code.
- A saved password is worth more than a cookie. It is sealed per person, readable by nobody (admins included), used only in
  that person's turns, only at its origin, and removable in Settings. An organization that turns the Browser module off
  stops all of it.
- Revoking a browser session does not remove the saved password. Settings says so next to the button.
- **Known limits.** sessionStorage is not kept. A login in a frame, a pop-up OAuth window, a passkey or a magic link goes to
  the live view. The browser does not disguise itself, so some sites will show a captcha. A crash can lose up to 60 seconds
  of state. The phone-approval watcher lives in memory; after an API restart it starts again when the person looks at the
  card. A server redirect out of the site is not stopped before its request leaves (as before this ADR). What was typed is
  scrubbed as text: a site that itself prints a password back in another form (split, encoded, drawn) is not caught, and on
  a site that prints it back plainly a bot that types the right guess sees it appear. A refusal on a page of its own is
  told by its words (six languages); one it can't tell counts as signed in until the bot meets the login again. An image
  the site loads from the provider can still show in a screenshot. The bot is kept out of secret fields, not out
  of clicks: a list of characters inside a frame, or one that appears under the pointer, can still be clicked. The Work Zone
  browser has no `secret_field` yet.
- Sessions sealed before this change load as they are and are replaced by the site's on the next sign-in.

## Validation

- The reader against a local HTTPS site on real Chromium: wrong password, identifier first, split code boxes, method choice,
  phone approval, provider on another domain, a frame that imitates the login, a page that moves while it is written.
- The whole API with that real browser, killed twice: still signed in, with cookies, localStorage and IndexedDB checked by
  the site itself; after the site ends the session only the code is asked (`signin-real.int.test.ts`).
- Isolation between people, bots and organizations, and a sentinel sweep over every text column, log, span, Redis message
  and answer (`signin-steps`, `leak-sweep`, `sandbox-cross-tenant`).
- No real account was used.
