---
quick_id: 261228-xdb
date: 2026-12-28
mode: full
---

# Context: the sidebar follows the person, and personal groups (meeting 2026-12-28, point 13b)

**Asked for** (0:59:09, 0:59:55): "que siempre salga todo cerradito, menos lo que ya tenías abierto", saved on the server
so the phone shows the same, and a way to group chats and agents.

## Checked before starting

- `origin/staging` = `origin/main` + 0 at 4db20c08c; no local branch has any of this. `feat/work-zone-model-switch` (13a) and
  `fix/chat-titles-archive-stuck` (15) do not touch the sidebar components yet.
- Folding lives in two localStorage keys: `ocw.workzone.sidebar.v1` (`{ key: collapsed }`) and
  `ocw.chat.sections.collapsed` (`[key]`). The Agent section's list folds nothing. Work Zone projects can't fold.
- Nearest precedents: `work_zone_user_preferences` (ADR-0050, owner-only row) and `message_saves` (private marks filtered by
  the readable set at read time, `user:` event, no audit).

## Decisions (no question to the owner: he asked for it ready)

- **D-01** Three owner-only tables: `sidebar_sections` (one row per person, key: open or not), `sidebar_groups`,
  `sidebar_group_items`. RESTRICTIVE `personal_owner_only` on each. Ids only: a chat's name is never stored.
- **D-02** Work Zone starts closed, projects and repositories included (they get their own toggle). "Needs you" starts open:
  it exists only while something waits on the person. Chats and Agents keep starting open, as today; only the complaint's
  sidebar changes its default.
- **D-03** The server is the authority. The browser keeps a cache of section keys (ids and booleans) so nothing flickers,
  and the changes not yet sent. Group names are never kept in the browser.
- **D-04** The old localStorage values are imported once per person and browser, and only fill keys the server lacks. The
  old keys are left in place, so going back a version loses nothing.
- **D-05** Groups in two areas: `chats` (channels, people, group chats, team bots, AI chats) and `agent` (the chats with one
  personal agent). A chat is in one group at most and leaves its usual place. A chat's list row still comes only from the
  module that owns it.
- **D-06** Losing access hides the chat (its id leaves the answer) and keeps the row, as `message_saves` does.
- **D-07** Not audited: a person arranging their own list (same as pins, saves, renames of their chats).
- **D-08** Out of scope: groups of Work Zone sessions (13a is changing those rows) and of personal agents in the switcher
  (at most 3 by default).
