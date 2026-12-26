# Phase 07.45 deferred items

Out-of-scope findings logged during execution. They are not fixed by the plan that found them.

## From 07.45-15 (web: packs)

- **Unlabeled task-list checkboxes on catalog skill Overviews (axe `label`, critical).** 108 catalog `SKILL.md`
  bodies end with a GFM checklist (`- [ ] …`). The shared `<Markdown>` renderer (`apps/web/components/markdown/`)
  renders each item as a disabled `<input type="checkbox">` with no accessible name, so axe flags every catalog
  skill's Overview tab. Fix in the renderer: give task-list inputs a name (for example `aria-label` from the item
  text) or render them as `role="img"` check marks. The fix is not in 07.45-15's files, and a shared renderer
  change needs its own tests. `e2e/tests/skill-packs.spec.ts` runs the catalog skill's screen check on the Versions
  tab until it is fixed.
  **Fixed in a6043753c:** each task-list checkbox gets an `aria-label` from its item text; the screen check is back on Overview.
