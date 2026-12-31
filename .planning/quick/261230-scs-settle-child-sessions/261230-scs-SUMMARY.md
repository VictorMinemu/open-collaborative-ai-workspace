---
status: complete
date: 2026-12-30
---

# Child sessions can be settled, by a person and by their parent (ADR-0204)

- `settle_child` on `ocw_session`, decided by the API as the running turn's author. It works while four others do.
- Settled and ended children take none of the 12 open places. A message that brings one back needs a free place.
- `children` lists the open ones first and marks the settled ones, only for devices that can read the mark.
- The parent's child list has the actions of the sidebar row, on desktop and phone. The sidebar already had them.
- Not run: the Playwright specs, `pnpm verify`.
