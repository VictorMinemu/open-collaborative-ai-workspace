---
quick_id: 261226-wzp
status: complete
date: 2026-12-26
---

# The Work Zone session on a phone

**Goal.** Below 768 px the conversation owns the screen. It had 8.5 % of a 380 × 532 viewport; the target is 75 % while
reading and 60 % while writing, without losing any control the wide layout has.

1. One top bar: menu, title with project and device, who else is here, Changes and ⋯.
2. ⋯ opens a sheet with the details, panels, usage, audience, transcript view and session actions.
3. The composer is one row. + opens attachments, model, thinking, permissions and the checkout strip. Stop takes Send's
   place while a turn runs and nothing is written.
4. The wide layout does not change.
5. Port the mobile browser tests through one helper, `e2e/support/session-controls.ts`.
