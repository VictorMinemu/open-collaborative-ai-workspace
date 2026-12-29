---
status: resolved
trigger: "2026-12-28 review, point 5: the bots' Live View does not open in the Windows app (Mac to be checked); it works on the web. It also disconnects while open and lags in control."
created: 2026-12-28
updated: 2026-12-28
---

## Symptoms

expected: Live View opens in the installed app as on the web; it stays connected while open; control feels direct
actual: "Couldn't connect to the live view." in the app; on the web, control ends after a drop or 10 idle minutes and the page closes; clicks and typing lag
errors: `live-view` goes `connecting` -> `error`; no console text beyond the policy refusal
reproduction: the hardened packaged macOS app against a local stack (`apps/desktop/e2e/workspace-live.e2e.ts`): signed in, chat open, Watch pressed; expected `live`, received `error`

## Causes (each verified)

1. **Renderer.** `connectLive` built `new WebSocket(...)` from the API address. In the installed app that address is
   `ocw-app://workspace` and the page's policy reaches no network. Every other socket and request uses the bridge.
2. **API.** With the bridge in place the upgrade still answered 403: `onRequest` and `preValidation` admitted the
   installed origin on the member operations and `/ws` only, and since ADR-0116 `/api/v1/live/...` resolves to a generic
   member operation, which needs headers a socket does not send. Both live hubs also received the web's origins only.
   The Work Zone browser had both defects.
3. **Drops.** Any end of the holder's socket released the lease as abandoned, which closes the page after input
   (ADR-0029). Control ended after 10 minutes without input. undici ended the API's stream from `sandboxd` after 300 s
   without a frame. An API restart lost the lease. On a device, `BrowserManager.armIdle` closed a page after 10 minutes
   without a call even while someone watched it.
4. **Lag.** 8 frames a second in control too; one round trip per mouse move, each with a focus read in the page; no
   limit on frames in flight, so a slow link showed old ones.

## Eliminated

- Windows itself: nothing in the path depends on the system. The Mac build fails the same way.
- Cookies: the bridge already sends the session cookie on `/ws`; the live routes were refused before it was read.

## Also found on Windows keyboards

AltGr may arrive as Ctrl+Alt. The page took `@`, `#` and `€` as shortcuts and typed nothing.

## Resolution

`docs/adr/0153-live-view-in-the-installed-app.md`; work in `.planning/quick/261228-liv-*`.
