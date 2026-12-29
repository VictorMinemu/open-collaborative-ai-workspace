# ADR-0159: a person's sidebar state and groups live on the server

- **Status:** Accepted
- **Date:** 2026-12-29
- **Supersedes:** in ADR-0031, only "Collapse is remembered per browser" and the sections that started open
- **Extends:** ADR-0059 (agent chats)

## Context

The Work Zone sidebar opened every department, project and session each time. What a person folded stayed in that
browser's localStorage, so the phone, the desktop app and a second computer each started again. Projects could not be
folded at all, and there was no way to put related chats together.

## Decision

1. **One private state per person and organization.** `sidebar_sections` (section key, open or not), `sidebar_groups` and
   `sidebar_group_items`. Tenant RLS plus the restrictive owner policy: an admin or a colleague reads no row.
2. **Ids, never names.** A section key is a fixed word or a stable id, checked by a closed pattern in the contract and in
   the database. Only a group's own name, which its owner typed, is stored.
3. **The Work Zone starts closed**: departments, Personal, Settled, and each project and repository. "Needs you" starts
   open, because it exists only while something waits on the person. Chats and Agents keep starting open. A closed section
   keeps the open row and what is new in sight, with a count of what is hidden: in the Work Zone the sessions waiting on
   the person (a closed project also counts its live ones), in Chats and Agents the unread and working chats.
4. **The server is the authority; the browser is a cache.** It keeps section keys with their booleans, and the changes not
   sent yet, per organization and person. A fold applies at once, survives being offline and is sent on return; the last
   choice wins per section. `sidebar.updated` on `user:<id>` says only which part changed. Group names never enter
   localStorage: until the first answer the lists show their usual skeleton.
5. **The old localStorage is imported once** per person, organization and browser. It only fills keys the server lacks, so
   a second browser never undoes newer choices. The old keys stay, so going back a version loses nothing.
6. **Groups are a view.** An area is Chats (channels, people, group chats, team bots, AI chats) or one personal agent. A
   chat is in one group at most and leaves its usual place in that person's list. A group grants nothing, notifies nobody
   and changes nothing for others. Deleting one gives its chats back to the list.
7. **Access is decided at read time.** A group lists the chats the person can read now, by the access rules of the chat
   module. A lost chat leaves without a trace in the answer; its id stays stored, so regaining access puts it back.
   The browser takes a row's title only from the module that owns the chat.
8. **Limits:** 500 sections, 50 groups per area, 200 chats per group. Group chats older than the loaded pages are read with
   `?ids=` in chunks of 40, because the desktop app's paths stop at 2,048 characters.
9. **No audit.** A person arranging their own list is not a sensitive action, as with saved messages and pins.

## Consequences

- Moving works by dragging on a desktop, and by "Move to group" from the keyboard and on a phone.
- A deleted project, agent or conversation removes its group items by foreign key. The key of a section that no longer
  exists stays until the 500 newest push it out; it shows nothing.
- A drop is accepted only when the drag began in the same page.
- Not included: groups of Work Zone sessions, and of the personal agents themselves.
