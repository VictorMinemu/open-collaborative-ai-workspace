# ADR-0170: a person's own order of the Work Zone sidebar

- **Status:** Accepted
- **Date:** 2026-12-29
- **Extends:** ADR-0159 (sidebar state), ADR-0158 (child sessions)

## Context

The Work Zone sidebar sorts itself: departments and projects by name, repositories and sessions by activity. A session
changes place each time somebody works in it, and nobody can put what matters to them on top. Chats already have personal
groups. The Work Zone had no way to arrange anything.

## Decision

1. **One private order per list.** `sidebar_orders` holds a list's key and its items, first to last. The lists are the
   sections (departments and Personal), the projects of a department, the repositories of Personal, the sessions of a
   project or a repository, and the child sessions of a session. Tenant RLS plus the restrictive owner policy, as in
   ADR-0159. Keys and items are fixed words or stable ids, checked in the contract and in the database.
2. **It is a view.** A row moves inside its own list only. Moving a session to another project, or a project to another
   team, stays a real change with its own permission and screen. No audit event, as in ADR-0159.
3. **No order means today's order.** In a list the person ordered, placed rows keep their place. New sessions go above
   them; new projects, repositories and sections go below. "Needs you" stays first and Settled last, both automatic.
4. **The cap follows the person's order and never hides what matters.** In an ordered list the sessions at work, with a
   queue, waiting on the person, or open always show, and a parent shows when one of its children does. They count in the
   cap, so a drop never makes another row vanish.
5. **The whole list is saved, not a move.** `PATCH /me/sidebar/orders` takes the lists that changed; an empty one returns
   to the automatic order. The same request can be sent again after being offline, and the last one wins per list. The
   browser applies it at once and keeps it until the server has it. Others of the person's devices hear
   `sidebar.updated`.
6. **Every write cleans up.** The API drops the ids and lists that are deleted, forgotten or archived. Row security
   answers what is still there, so an item of somebody else and one that never existed are the same. A settled session
   keeps its place, because it may come back.
7. **Limits:** 500 items per list, 200 lists and 5,000 items per person. The lists changed longest ago leave first.
8. **Dragging reads the rows on screen.** dnd-kit, already used by the board, gives the press, the floating label and the
   scroll at the edges. The place of the drop is computed from the rows, and the list is held still while a row is in the
   hand, so an answer that arrives never moves the target. An invalid place shows no line and does nothing.
9. **The same without dragging.** "Move up", "Move down" and "Reset … order" are in the menu of each row, and Alt+↑ /
   Alt+↓ move the focused row. A live region says the new position. On touch a hold of 250 ms picks a row up, a swipe
   scrolls, and a hold that goes nowhere opens the row's menu.

## Consequences

- Sessions of a project beyond the cap are ordered from the sidebar only once they show there (open, at work or waiting).
- Closed lists and search results cannot be arranged; a closed list keeps showing its rows in the person's order.
- Two devices that order the same list while one is offline keep the last order that arrives.
- An archived session that is restored comes back as a new one, on top.
- An installed app older than its server ignores the orders. A newer app on an older API keeps them on that computer until
  the API knows them.
- The desktop app reaches the new route through its closed list of operations.
