---
phase: 34-personal-whatsapp-for-alter
plan: "09"
subsystem: messaging
status: complete
tags: [whatsapp, personal, read-model, rls, follow-ups, cursors]
requires:
  - phase: 34-01
    provides: "personal tables, owner-only and expiry/tombstone policies, generated search column"
  - phase: 34-03
    provides: "WhatsAppChatView, WhatsAppMessageView, WhatsAppChatName/SenderName, WHATSAPP_LIMITS"
provides:
  - "personal-read.ts: listAllowedChats, listChatNames, readMessages, searchMessages, hasNewSince, readNew"
  - "PERSONAL_CHAT_LABELS (neutral chat and group labels), PersonalChatName, PersonalMessages, PersonalRefusal"
affects: [34-12, 34-13, 34-15]
tech-stack:
  added: []
  patterns:
    - "Read functions take the caller's owner transaction; explicit allowed and visibility predicates on top of RLS"
    - "Display names are validated with the contract schema and replaced by a neutral label, never failing the answer"
key-files:
  created:
    - apps/api/src/modules/messaging/personal-read.ts
    - apps/api/src/modules/messaging/personal-read.int.test.ts
  modified: []
decisions:
  - "A name is shown only if WhatsAppChatName/WhatsAppSenderName accept it and it has no control or format character (bidi, zero-width); otherwise the chat reads as Chat or Grupo and the sender as null"
  - "listChatNames rows carry both allowed (readable now under the scope) and chosen (in the member's stored list); the chosen filter uses the stored list"
  - "Follow-up messages must be sent at or after the automation's creation AND past the chat cursor (the plan said cursor OR creation): a late history copy of an older message never wakes a follow-up"
  - "hasNewSince and readNew count only an automation with source_kind personal_whatsapp that runs as the rows' owner"
  - "readNew caps by newPerRun and by serialized size (32 KiB minus 2 KiB envelope, or a smaller maxBytes), always returns at least one message, and moves cursors only to what it returned"
metrics:
  duration: "about 30 minutes"
  completed: 2026-12-28
actuals:
  tokens: 11000
  tasks: 2
  commits: 3
---

# Phase 34 Plan 09: Personal read model and follow-up cursors Summary

This plan adds one module-owned read model for a member's own WhatsApp. It lists allowed chats and every chat name, reads and searches messages, and handles the follow-up cursors. The allowlist, retention, tombstone and name rules live in that one file. Plans 12, 13 and 15 build on it.

## What was built

`apps/api/src/modules/messaging/personal-read.ts`. Every function takes `tx`, which must already be the owner's tenant transaction, plus the link id. None of them opens a transaction, and none selects `address_id`.

- **`listAllowedChats(tx, { linkId, cursor })`**:
  - Allowed means scope `all`, or scope `chosen` with the chat chosen. Nothing is allowed under `none`.
  - Newest activity first, 50 a page, returned as `WhatsAppChatView`.
- **`listChatNames(tx, { linkId, q, filter, cursor })`**:
  - Every chat name, 50 a page, with the filtered `total`.
  - `q` is case and accent insensitive (`app.unaccent(lower(..))`). LIKE wildcards in `q` are matched literally.
  - Filters: `groups`, `people`, `chosen`.
  - Each row carries `allowed`, `chosen`, `suggested` (from `messaging_personal.suggested`) and `hasMessages` (visible messages only).
- **`readMessages(tx, { linkId, chatRef, before, limit })`**:
  - At most 50 visible messages of an allowed chat, newest first (`sent_at`, `seq`), with `more`.
  - A disallowed or unknown chat answers `chat_not_allowed`.
  - A `before` anchor that has expired or been deleted answers `expired`.
- **`searchMessages(tx, { linkId, query, chatRef, limit })`**:
  - Matches the generated `search` column with `websearch_to_tsquery('app.ocw_simple', query)`, the same unaccent configuration the column uses.
  - Searches only allowed chats. A `chatRef` narrows it to one chat; a disallowed `chatRef` answers `chat_not_allowed`.
- **Names (34-03 hand-off):**
  - Any name that the contract schema rejects is replaced by `PERSONAL_CHAT_LABELS.chat` ("Chat") or `.group` ("Grupo"). So is a null name, and any name containing a control or format character.
  - A sender name like that becomes `sender: null`. The owner's own messages always have `sender: null`.
  - The tests cover "Cena 28.12.2026" (a group), "+34 600 11 22 33" (a contact and a sender), a bidi override and a null name. Every view parses with `WhatsAppChatView` / `WhatsAppMessageView`.
- **Hidden rows:** every message query adds `expires_at > now()` and `revoked_at is null`. The restrictive policy enforces the same rule, so tombstones and expired rows never appear.
- **`hasNewSince(tx, { automationId, linkId, createdAt })`**:
  - One `limit 1` query: an incoming message in an allowed chat, visible, sent at or after `createdAt`, with `seq` above that chat's cursor (no cursor counts as 0).
  - The automation must be `source_kind = 'personal_whatsapp'` and run as the rows' owner.
- **`readNew(tx, { automationId, linkId, createdAt, limit, maxBytes })`**:
  - Takes an advisory lock per automation, then returns the same set oldest first by `seq`.
  - Returns at most `limit` messages (≤ 100), and at most `maxBytes` of serialized views (default 30 KiB), but always at least one.
  - Upserts one cursor per chat to the highest returned `seq` (`greatest`) in the caller's transaction. Each chat's returned messages are the start of its unread list, so a cursor never skips a message it did not return.

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1 | suite failed to import `./personal-read` (module missing) | da1a478a7 (8 cases) |
| 2 | 4 failed: `hasNewSince is not a function`, `readNew is not a function` | 0077e9b0d (4 cases) |

Each task was committed once, with its tests and code together, after RED had been observed.

## Verification

- `pnpm exec vitest run apps/api/src/modules/messaging/personal-read.int.test.ts`: 12/12 pass on an ephemeral testcontainers database (`startTestDatabase` plus `createTenantDb` as the `ocw_app` role).
- `pnpm --filter @ocw/api typecheck`: clean.
- `biome check` on both files: clean.
- `grep -n "address_id\|addressId" personal-read.ts`: no output.
- Not run: `pnpm verify`, per the shared execution rules (focused checks only).

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 2 - Correctness] Follow-up reads are bounded by answer size inside readNew**
- **Found during:** Task 2
- **Issue:** The route (plan 12) cuts answers at 32 KiB. If `readNew` advanced cursors over 100 messages and the route then dropped some of them, those messages would never be read.
- **Fix:** `readNew` takes `maxBytes` (capped at 32 KiB minus a 2 KiB envelope) and moves cursors only up to the messages it returned.
- **Commit:** 0077e9b0d

**2. [Rule 2 - Security] Only the owner's personal-WhatsApp automation counts**
- **Found during:** Task 2
- **Issue:** The plan passes `automationId` from the caller. Another member's automation id could otherwise read the owner's new messages, and write cursors under its id.
- **Fix:** Both queries join `automations` on `run_as_user_id = owner_user_id` and `source_kind = 'personal_whatsapp'`. A test shows that a foreign automation reads nothing and writes no cursors, even in the owner's own transaction.
- **Commit:** 0077e9b0d

**3. [Rule 1 - Correctness] Creation time always applies**
- **Issue:** The plan said "past the cursor, or, with no cursor, sent at or after creation". Under that rule, a history copy of an older message that arrives after a cursor exists would wake the follow-up.
- **Fix:** Both conditions now always apply. This is stricter, and every case in the plan still holds.

**4. [Rule 2 - Security] Invisible characters in names**
- **Issue:** The 34-03 contracts strip format characters before their address check, so they accept a name that carries a bidi override or a zero-width character. The hand-off asks for such names to be replaced.
- **Fix:** Names with `\p{Cc}` or `\p{Cf}` read as the neutral label.

### Additive API surface

- `listChatNames` rows add `chosen`, which is the stored list, next to `allowed`, which is the effective right under the scope. The picker (UI-SPEC 3.1) needs the stored list. It also needs it under scope `none`, where nothing is readable.

## Hand-offs

- **Plan 12 (read route):**
  - Map `chats` to `listAllowedChats` (scope `allowed`) or `listChatNames` (scope `names`; drop `chosen`, `suggested` and `hasMessages`, because `WhatsAppChatView` is strict).
  - Map `read` to `readMessages`, `search` to `searchMessages`, and `new` to `readNew`. Pass the route's byte budget as `maxBytes`.
  - The refusals `chat_not_allowed` and `expired` match `WHATSAPP_REFUSALS`.
- **Plan 13 (runner):** call `hasNewSince` in the run-as owner's transaction with the automation's `created_at`.
- **Plan 15 (scope routes):** `listChatNames` returns `{ chats, total, nextCursor }`. `q` matches stored names, so a member who searches for a number can find a chat that is shown as "Chat". That is the member's own data, and the agent's `chats` request has no `q`.

## Known Stubs

None.

## Threat Flags

None. The plan adds no endpoint, no new access path and no schema change. Threats T-34-09-01 to 04 are mitigated and tested: the allowed and expiry predicates, the other-member and other-org cases, the cursor upsert in the same transaction, and limits of 50, 100 and 32 KiB.

## Self-Check: PASSED

- FOUND: apps/api/src/modules/messaging/personal-read.ts, apps/api/src/modules/messaging/personal-read.int.test.ts
- FOUND commits: da1a478a7, 0077e9b0d
