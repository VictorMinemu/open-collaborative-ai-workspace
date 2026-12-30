---
status: complete
date: 2026-12-29
---

# Settling a session takes it off the active list at once

## Cause

- The sidebar kept the open session in its project row even when a person had settled it, so it showed twice.
- The row moved only after the API answered, and a list read that left before the settle could bring it back.
- On a phone the sidebar's focus survival never attached: its `<nav>` mounts with the drawer.

## Change

- `isSettledAway`: a settled session with nothing in progress leaves its group, the open one included (ADR-0049's rule
  for work in progress is unchanged; an open session inactive for another reason stays as before).
- `useWorkSessions` draws a pending settle or reopen over the list and never writes it there, so a refusal needs no
  rollback. The answer refetches the list, which replaces any older read under way.
- Children of a settled parent become rows of their own and take no place from the other three.
- Focus goes to the next row of the section, on phones too.

## Checked

- Unit and static-markup tests; the real web app in Chromium at 1440 and 390 with a mocked API and socket.
- Not run: the new Playwright cases (`work-zone-session-settle`, `work-zone-child-sessions`). The isolated stack needs
  an environment file, which the workspace policy blocks for agents. Not run either: `pnpm verify`.
