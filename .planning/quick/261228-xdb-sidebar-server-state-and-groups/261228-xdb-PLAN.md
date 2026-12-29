---
quick_id: 261228-xdb
date: 2026-12-28
must_haves:
  truths:
    - A new person's Work Zone sidebar shows every department, project and repository closed
    - What a person opens or closes on one device shows on their other devices, and in no one else's
    - Old browser state is imported once and never overwrites the server's
    - Folding works at once, offline too, and is sent when the connection returns
    - Groups of chats and of agent chats can be created, renamed, ordered, filled and deleted; deleting keeps the chats
    - A chat the person can no longer read is absent from the group answer, name and id
    - Unread chats and sessions waiting on the person show inside a closed group, section or project
  artifacts:
    - packages/contracts/src/sidebar.ts
    - packages/db/drizzle/20270119090000_sidebar_state/migration.sql
    - apps/api/src/modules/sidebar/index.ts
    - apps/web/lib/sidebar-state.ts
    - apps/web/components/shell/sidebar-groups/
    - docs/adr/0159-sidebar-state-and-personal-groups.md
  key_links:
    - "`sidebar.updated` on `user:<id>` refetches `GET /me/sidebar` (onBootstrapFrame)"
    - "group item rows come from `GET /channels`, `/dms`, `/ai-chats?ids=`, `/agents/:id/chats?ids=`"
---

# Plan

## Task 1: contracts, tables and API (test first)
- files: `packages/contracts/src/sidebar.ts`, `packages/db/src/schema/app.ts`, migration `20270119090000_sidebar_state`,
  `packages/db/sql/post-migrate.sql`, `apps/api/src/modules/sidebar/*`, `ids` filter on the two chat lists
- action: section keys with a closed grammar; owner-only tables; `GET /me/sidebar`, `PATCH /me/sidebar/sections`, groups CRUD,
  `PUT /me/sidebar/placements/:conversationId`; caps; per-person lock; `sidebar.updated`
- verify: schema int test (RLS across people and organizations), API int test, `rls-isolation`, `upgrade`
- done: both suites pass on a real PostgreSQL

## Task 2: folding on the server in Work Zone, Chats and Agents (test first)
- files: `apps/web/lib/sidebar-state.ts`, the three sidebars, Work Zone `model.ts` and `rows.tsx`
- action: store with cache and pending changes; import; closed defaults; per-project toggle
- verify: store unit tests, model tests, component tests
- done: no flicker on load, offline change survives a reload and is sent once

## Task 3: personal groups in the UI (test first)
- files: `apps/web/components/shell/sidebar-groups/*`, `chat-sidebar.tsx`, `agent-chat-list.tsx`, row menus
- action: group sections, picker (menu, keyboard, phone sheet), rename, order, delete, drag with a pointer
- verify: component tests, e2e on a real stack at 1440 and 390 with screenshots
- done: flows work by pointer, keyboard and touch

## After: ADR-0159, summary, review, clean-up
