---
quick_id: 261228-xdb
status: complete
date: 2026-12-29
---

# The sidebar follows the person, and personal groups: summary

Point 13b of the review of 2026-12-28. [ADR-0159](../../../docs/adr/0159-sidebar-state-and-personal-groups.md),
migration `20270119090000_sidebar_state`.

## Delivered

- The Work Zone starts closed: departments, Personal, Settled, each project and each repository. "Needs you" stays open.
- What a person opens or closes in Work Zone, Chats and Agents is on the server, per person and organization. It applies
  at once, waits while offline, and the old browser state is imported once.
- Personal groups of chats and of one agent's chats: create, rename, order, move (drag, menu, keyboard), delete. Deleting
  keeps the chats. A chat the person can no longer read is absent from the answer.
- Closed groups, sections and projects keep the open row and what is new or waiting in sight, and count what they hide.

## Merged with points 13a and 15

- Child sessions stay right under their parent, in a closed project too, when both remain in sight.
- Archiving is as point 15 left it: the archive button on each row, also inside a group, and Archived at the list's end.
  An archived chat leaves its group's rows and comes back to the group when restored.
- A proxy's own 404 while the API restarts is not taken as a refusal of the sidebar's read.

## Deviations from the plan

- The Chats and Agents sections also fold by date and kind, with the same store.
- An independent review found six client defects (a request loop when the read fails, a first change that stopped the
  first read, archived AI chats read by id, realtime against changes on their way, wording, the count when deleting).
  All fixed with a test.

## Follow-ups

- Groups of Work Zone sessions, and of the personal agents in the switcher (D-08).
