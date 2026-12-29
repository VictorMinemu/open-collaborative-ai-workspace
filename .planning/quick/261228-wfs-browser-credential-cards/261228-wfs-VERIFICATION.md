---
quick_id: 261228-wfs
status: human_needed
date: 2026-12-29
---

# Verification

On the tree with `integration/reunion-2812` (04cf01963) merged in.

| Must have | Evidence |
| --- | --- |
| A card with the page's own fields; submitting it signs in | `signin-steps.int`, `signin-card.spec` (1440 and 390) |
| Second factor, method, phone approval, refusal: same card | same, and `signin-form.test.mjs` on real Chromium |
| No secret in model, chat, logs, audit, jobs, snapshots, screenshots | `leak-sweep.int` (sentinels), `signin-form.test.mjs` |
| Written only at the https origin on the card, top document only | `signin-form.test.mjs`, `signin-steps.int` |
| Used again without asking, and after the site ends the session | `signin-real.int`, `signin-steps.int` |
| State survives a dead container | `stack-smoke.mjs` and `browser-journey.spec` (real `brw`, `docker kill`), `signin-real.int` |
| Isolation between people, bots and organizations | `signin-steps.int`, `sessions.int`, `sandbox-cross-tenant.int` |
| Crossing with ADR-0150: no secret and no saved sign-in through the chat | `signin-steps.int` ("what the person writes in the chat"), `signin-form.test.mjs` |

## Not run

`pnpm verify`, `gate:compose`, `sandbox-proof.sh`, the `keys-*` e2e specs. Nothing was tried on a real site or account.

## For a person

A real site with an own account: password, code, restart of the `brw` container, and the same from a phone.
