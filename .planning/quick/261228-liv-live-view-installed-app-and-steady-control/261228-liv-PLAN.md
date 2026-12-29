---
quick_id: 261228-liv
mode: quick-full
date: 2026-12-28
---

# Live View in the installed app, control that survives a drop, less delay

Point 5 of the 2026-12-28 review. Causes in `.planning/debug/live-view-installed-app.md`; decisions in ADR-0153.

## Must be true

1. In the installed app a person watches, takes control, types and hands back, for a bot's page and a Work Zone page.
2. A cut connection comes back to the same page with control; nobody else sees it meanwhile.
3. An open view keeps the page; closing it brings the normal limits back; a notice comes before control ends.
4. Input to image is measured before and after on the same bench.
5. No check is weaker: same proof as `/ws`, the resolver decides, F-5, U-2, HI-03 and P-10 stand.

## Tasks

1. **contracts + engine + agents**: limits, `resume`, `ack`, `resumable`, `WorkspaceLiveTarget`; rate per state; no focus
   read for moves.
2. **db + api**: `browser_contexts.lease_id` (migration 20270114090000); resume, wait, pings, acks, joined input in both
   hubs; the two live paths for the installed origin.
3. **desktop**: main opens the live sockets by kind and id with its own proof.
4. **web**: one client for both transports that recovers control; notices; AltGr; press mark.
5. **local runtime**: a watched page is not idle.
6. **Verify**: unit and integration tests, the bench, the packaged app with a network cut, guard.
