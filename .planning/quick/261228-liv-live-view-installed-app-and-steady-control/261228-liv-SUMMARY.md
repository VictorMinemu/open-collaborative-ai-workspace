---
quick_id: 261228-liv
status: complete
date: 2026-12-29
commits: [ef54d6536, 2f69836d8, e52619fcf, 0ea53abe7, d015ced98, 51888b887, 0dc96827c, 446cd3480, 70ed24278, c1745cdae, b3232a986]
---

# Summary: the live view in the installed app, steady control, less delay

Point 5 of the 2026-12-28 review. Causes: `.planning/debug/live-view-installed-app.md`. Decisions and measurements:
`docs/adr/0153-live-view-in-the-installed-app.md`. Migration: `20270114090000_takeover_lease_id`.

## Changes

| Commit | What |
|--------|------|
| `ef54d6536` feat(contracts) | The key of a control lease, frame confirmations, and the live targets the installed app may ask for. |
| `2f69836d8` perf(browser-engine) | 20 frames a second in control; no focus read for a batch that only moves or scrolls. |
| `e52619fcf` fix(local-runtime) | A watched page is never closed for inactivity; the count starts when watching stops. |
| `0ea53abe7` feat(api) | Both hubs: resume by key, 120 s grace, 60 minutes with the view open, frame window, joined moves. The installed origin is admitted on exactly the two live routes, with the proof of `/ws`. |
| `d015ced98` fix(desktop) | Main opens the live sockets by kind and id. |
| `51888b887` fix(web) | One client for both views: bridge, reconnection, notices, click mark, AltGr and Option characters as text. |
| `0dc96827c` fix(api) | An expired lease after input is not taken again as untouched (found by the commit security review; older than this work). |
| `446cd3480` perf(api) | One frame travels alone only when the link needs more than two round trips to carry it. |
| `b3232a986` test(e2e) | The idle specs jump 55 minutes instead of 9. The phone spec ends each private turn: since the bot takes one at a time, every test after the first waited forever (older than this work). |
| `c1745cdae` test(desktop) | The packaged app through watch, control, typing, a network cut and hand back. |

## Verification

- Packaged macOS app, final code: `packaged-workspace.mjs --ordinary workspace-live.e2e.ts`, passed. The same steps on
  the original code ended in `error`.
- Web, isolated stack: `live-view`, `browser-tab`, `work-zone-browser` passed on desktop, `live-view-phone` 5/5,
  `browser-tab` and `work-zone-browser` on mobile.
- Integration, real PostgreSQL and Redis: both hubs, takeover, leases, sign-ins, audit, relay, link and
  `desktop-origin`, 163 passed; `takeover` 22/22, `live-view` and the Work Zone hub 47/47 again on the final code.
- Unit: contracts, browser-engine, web, desktop, API and local-runtime suites of the touched areas.
- `tsc` of the touched packages and `e2e`, Biome on the touched files, `pnpm guard`: pass.
- Not run: `pnpm verify` (review rule), `browser-journey.spec.ts` (needs the real sandbox images), Windows.

## Open

- A real Windows machine. The check is in the task's report.
- Other paths of the installed app that still ask `ocw-app://workspace/api/v1/...` directly and get 404 (not the live
  view, not changed): Work Zone queue thumbnails (`components/work-zone/queue-panel.tsx`), HR's Export to Excel
  (`components/hr/month-run.tsx`) and the receipt photo link (`components/hr/month-progress.tsx`).
- On a full 6 Mbit/s link nothing got faster; a click while the pointer moves takes about 40 ms more.
