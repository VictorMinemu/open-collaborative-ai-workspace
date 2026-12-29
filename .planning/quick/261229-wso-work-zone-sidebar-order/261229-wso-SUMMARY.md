---
status: complete
date: 2026-12-29
---

# A person's own order of the Work Zone sidebar (ADR-0177)

## Change

- A person arranges sections, projects, repositories, sessions and child sessions by dragging, from the menu ("Move up",
  "Move down", "Reset … order") or with Alt+↑ / Alt+↓. Private per person and organization, on every device.
- `sidebar_orders` (migration `20270125090000_sidebar_orders`), `PATCH /me/sidebar/orders`, part `orders` of
  `sidebar.updated`, and the route in the desktop app's closed list.
- The settle fix (261229-sol) is merged in: a child freed by a settled parent takes a place in the order and none in the
  cap.

## Checked

- Contracts, database (RLS), API and web tests; lint, guard and typecheck.
- `e2e/tests/work-zone-sidebar-order.spec.ts` in Chromium with mouse (1440) and touch (390).
- The browser found and this fixes: a finger's hold and release also opened the row's link, and Tab lost the focus on the
  hidden ⋯ of a section or repository.
- Neighbouring specs (sidebar, state, actions, attention, settle, child sessions), in batches: the pairing limit answers
  429 when they all share one stack.
- Not run: the full `pnpm verify`, the installed desktop app, Safari and a real phone.
