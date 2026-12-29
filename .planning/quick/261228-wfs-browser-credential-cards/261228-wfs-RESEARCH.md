# Quick 261228-wfs — Research

## Why "saved sessions" did not hold (read in the code at fd55ecba4)

| Cause | Where |
| --- | --- |
| The whole session expired with its first short-lived cookie | `browser/sessions.ts` `expiryOf` (min of cookie expiries) |
| `instagram.com` and `www.instagram.com` were different sites | `siteKeyOf` exact host; `sessionLoadedFor`, `crossSiteFor`, approvals compare exact hosts |
| Sibling subdomains and the identity provider hop were dropped | `agent.mjs` `contextExportState`, `keepForSite` |
| IndexedDB (Firebase, WhatsApp, Outlook tokens) never exported | `context.storageState()` without `indexedDB` |
| State changed in a plain takeover was not saved | `onHandBack` returns `none` without a waiting card |
| Idle close and container restart lost everything since the last bot operation | sandboxd idle stop has no export |
| Real sites always fell back to the live view | `profile-services.ts` only knows the fixture |

User agent, viewport, locale and time zone are fixed by the pinned Chromium build and image, so they are stable between
restarts; nothing disguises them. `sessionStorage` is per tab by definition and is not kept.

## Reuse

- Card, hold, expiry, card-action turn and audit: `browser/signin.ts` (07.8-21).
- Vault: `signin_profiles` + sealed secrets (ADR-0071). Keychain screens list and remove both kinds already.
- `tldts` is already a dependency of `apps/api`.
- Playwright 1.64.1 `storageState({ indexedDB: true })` exports and `newContext({ storageState })` restores IndexedDB.

## Rejected

- Persistent Chromium profile per person × bot on a volume: plaintext cookies at rest in the sandbox host, one Chromium
  process per profile, and a second store next to the sealed one.
- Letting the bot type with a "secret handle": the model would drive a page holding a secret and choose where it goes.
- Asking the model to describe the form: untrusted page text would decide which secret is asked.
