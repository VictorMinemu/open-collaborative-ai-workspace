---
quick_id: 261228-xdb
status: human_needed
date: 2026-12-29
---

# Verification

On the branch merged with `integration/reunion-2812` (`b1774cf7a`).

| Truth | Evidence |
|-------|----------|
| A new person's Work Zone is closed | `sidebar-state` (browser, 1440 and 390), `model.test` |
| What a person opens shows in their other browser, and in no one else's | same spec with a second browser; `sidebar.int`, `sidebar-schema.int`, `rls-isolation.int` |
| Old browser state is imported once, never over the server's | `sidebar-state.test`, `sidebar.int` |
| A fold made offline applies at once and is sent on return | browser spec with the network off |
| Groups: create, rename, order, move, delete; the chats stay | browser spec by drag, menu and keyboard; `sidebar.int` |
| A lost chat leaves no id or name in the answer | `sidebar.int`, browser spec |
| Unread and waiting rows stay in sight in a closed group or project | `model.test`, `chat-groups.test`, browser spec |
| Child sessions stay under their parent, also in a closed project | `model.test`, `work-zone-child-sessions` |

## Checks after the merge

- Web, focused: 20 files, 327/327. API and database on real PostgreSQL: 5 files, 162/162 (`upgrade`, `sidebar-schema`,
  `rls-isolation`, `sidebar`, `agent-chat-list`).
- `tsc` clean in contracts, db, api, web and e2e.
- Browser, desktop and phone: `sidebar-state`, `work-zone-child-sessions`, `work-zone-sidebar`,
  `work-zone-sidebar-attention`, `work-zone-sidebar-actions`, `chat-sidebar`, `agent-row-menu`.

## Fails without this work too

Run on `b1774cf7a` alone, same machine and stack:

- `work-zone-session-settle` "the session's agent settles it when asked": the settle tool's card never appears.
- `work-zone-visibility` "the whole panel" on a phone: the panel does not close with Escape after picking people.

`agent-section` "the first page opens private work" fails on the base commit as well (point 15's verification).

## Not run

- `pnpm verify` (coordination rule), CI, and the full browser suite on the merged tree.
- The installed desktop app and a real phone.
- `work-zone-personal-projects` on a phone: it needs the packaged desktop.

## Unstable

- `agent-chats-recover` "one tap archives a chat" on a desktop failed 2 of 20 times on this branch, at two different
  steps, each a 5 s wait with the machine at a load of about 24. It then passed 15 times in a row, also after its own
  API restart, and 4 of 4 without this branch. No cause found in the code; no trace of a failure exists.
