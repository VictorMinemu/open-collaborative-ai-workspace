---
quick_id: 261228-wfs
slug: browser-credential-cards
mode: quick-full
adr: ADR-0152
migration: 20270112090000_browser_signin_cards
must_haves:
  truths:
    - A page asking user and password posts a card with those fields; submitting it signs in and the bot continues
    - Second factor, method choice, phone approval and a rejected password each update the same card
    - No password or code reaches the model, chat, logs, audit, jobs, snapshots or screenshots
    - Values are written only to a top-level https document whose origin equals the one on the card
    - Saved sign-ins are used without asking on the next visit and when the site session expires
    - localStorage, IndexedDB and sibling-subdomain cookies survive a killed browser container
    - Another member, bot or organization can neither read nor use any of it
  artifacts:
    - infra/sandbox/browser/signin-form.mjs
    - apps/api/src/modules/browser/{site,signin-steps,signin-vault,signin-step-routes,keep-alive}.ts
    - apps/web/components/browser/sign-in-steps.tsx
    - docs/adr/0152-browser-credential-cards.md
---

# Plan

## T1 Browser agent and protocol
Files: `packages/contracts/src/{browser,sandboxd-protocol,agent-cards}.ts`, `infra/sandbox/browser/{signin-form,agent}.mjs`,
Dockerfile, `apps/sandboxd/src/{browser,server}.ts`, `infra/fake-model/fake-sandboxd.mjs`, local test site.
- Op `contextSignIn` `{ action: read | fill | choose | end, origin?, values?, optionId? }` → step
  `{ kind, origin, secure, fields[{id,kind,label}], options[{id,label}], error, hint, number }`, kinds `credentials`,
  `identifier`, `password`, `code`, `choice`, `approval`, `captcha`, `unknown`, `none`.
- `fill`: main frame only, isolated world, `location.origin === origin` and `https:` checked in the same synchronous
  function that sets the values; http form actions refused; the button is clicked by hit-tested coordinates.
- From the first fill until `contextLock` or close, every other bot op on that page answers `paused`; the site lock is
  relaxed for the site's own redirects.
- Typed passwords and codes are kept in memory only to scrub snapshots, titles and screenshots of that page.
- Site lock gains `siteLockSubdomains` and `linkedHosts`; export gains IndexedDB, subdomains, linked hosts, `passive`.
Verify: Node tests of the reader against the local site in real Chromium; sandboxd tests.

## T2 Database
Migration: `browser_signin_requests` (`step`, `step_no`, `origin`, `filled_at`, `claimed_at`, `attempts`, `save`,
`draft_secret_id`; live-only unique index), `browser_sessions` (`pending`, `linked_hosts`), `signin_profiles`
(`auto_use`, `last_used_at`). Trigger: a request leaving `waiting`/`signing_in` clears `step`, deletes the draft secret
and, unless signed in, the pending session. The sweep function also lists organizations with signed-in open pages.

## T3 API
- `site.ts`: `siteOf`, `sameSite`. Used by session lookup, seal, `sessionLoadedFor`, `crossSiteFor`, approvals. Rows with
  an exact-host key still load; the AAD uses the row's own key.
- `signin-steps.ts`: read → saved sign-in → fill loop (≤ 6) → card or done; person submit/choose/check with an optimistic
  claim on the step number; 15 min per step, 60 min in total, 5 rejected attempts.
- First fill links a `pending` owner-only session to the page, so the live view treats it as private before anything is
  typed. Abandoning after a fill closes the page and deletes the row.
- `signin-vault.ts`: draft sealed while the sign-in runs; stored in `signin_profiles` only when accepted; a rejected
  saved password turns `auto_use` off.
- `keep-alive.ts`: every 60 s, open pages with a session are exported passively and re-sealed if changed.
- `ocw_browser_signin` answers `signed_in`, `posted` or `no_form`.
Verify: integration tests on ephemeral PostgreSQL, including the real browser agent as the sandbox, killed and restarted.

## T4 Plugin sentences
Tool descriptions and result sentences: saved sign-ins are automatic, the platform asks with a card, never tell the
person to log in; verify with a snapshot.

## T5 Web
Card body per step (password manager friendly inputs, one-time-code autofill, options, approval wait, save switch, live
view as a secondary link), only for the requester; steps fetched from an owner-only route, never in the card payload.
Settings copy. Screenshots desktop and mobile.

## T6 Evidence and docs
Sentinel sweep (logs, audit, messages, jobs, model context), isolation across members, bots and organizations, restart
proof, ADR-0152, `docs/` update, `pnpm guard` once, independent security review of the diff, fixes, SUMMARY and
VERIFICATION.

## Amendments after the independent plan check (2026-12-28)

1. A request that ends without success after a fill closes its page (`private_close_pending`) in the same transaction,
   before the pending session row is deleted, whichever path ends it (a database trigger, not only the API).
2. A pending session is always a separate placeholder row (the owner × bot × site uniqueness becomes partial). It is
   never loaded, listed, re-sealed or treated as expired. On success the state is sealed into the site's row and the
   placeholder goes.
3. The pending row is committed and announced before the fill, and the agent sends no screencast frame from the start of
   the first fill until longer than the live view's poll.
4. The card's origin and the session's site are separate. The site is the registrable domain of the page the sign-in
   ends on; the lock may widen from a host to its own site.
5. Linked hosts are for state and for redirects started by a page. A bot navigation there still needs the cross-site
   approval, and actions there count as signed in.
6. Hand back is step-aware: it re-reads the page and shows the next step or finishes. No fill while a person controls.
7. `keepForSite` and `siteKeyOf` stay as they are (the Work Zone browser uses them); the bot browser gets new functions.
8. Page text in a step is scrubbed of everything typed and clipped in the agent, and cleared when the request ends.
9. Drafts use the owner-only `signin_profile` secret kind and are removed by a SECURITY DEFINER trigger on end or delete.
10. The migration ends stale waiting requests before creating the live-only index; a new request does the same.
11. A re-seal carries when its export started; an older export never replaces a newer state (`state_at`).
12. Pop-ups follow the site, not the exact host; the saved sign-in loop stops while the call still has time to answer and
    hands the rest to the card; the audience rule is checked again before every fill.
