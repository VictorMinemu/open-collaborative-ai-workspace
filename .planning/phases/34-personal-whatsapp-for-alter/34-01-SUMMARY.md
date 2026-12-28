---
phase: 34-personal-whatsapp-for-alter
plan: "01"
subsystem: messaging
status: complete
tags: [whatsapp, personal, rls, migration, tracer]
requires: []
provides:
  - "Personal frames in the worker link contract (scope, fetch_history, chats, personal, history_done, code, personal_send), PersonalJid, PersonalScope, PersonalText (participant, participantAlias), PersonalPermit, PAIR_CODE_WINDOW_MS"
  - "Migration 20270102090000_personal_whatsapp: personal links (mode, owner_user_id), messaging_org_settings, messaging_personal, messaging_personal_chats, messaging_personal_messages (author key, tombstones, search), messaging_personal_cursors, messaging_personal_drafts, automations.source_kind, the whatsapp card kind"
  - "Owner-only PERMISSIVE + RESTRICTIVE policies on the five personal tables; restrictive owner clause on messaging_links; owner clause on messaging_credentials"
  - "app.messaging_personal_due, app.purge_expired_personal_messages, app.purge_personal_whatsapp_of, app.prune_messaging_key_receipts; trim_personal and erase_personal_draft triggers"
  - "personal-ingest.ts: personalAllowed, loadPersonalScope, ingestChats, ingestPersonal, historyDone; controller routing in whatsapp.ts"
  - "testing-whatsapp.ts: personalWorker, seedPersonalLink, personalFixture"
affects: [34-02, 34-03, 34-06, 34-07, 34-11]
tech-stack:
  added: []
  patterns:
    - "Controller reads the link user-less, then writes personal tables in a second withTenant as the owner"
    - "Message identity = provider id + author (from_me, sender_handle) with NULLS NOT DISTINCT"
key-files:
  created:
    - packages/db/drizzle/20270102090000_personal_whatsapp/migration.sql
    - packages/db/drizzle/20270102090000_personal_whatsapp/snapshot.json
    - apps/api/src/modules/messaging/personal-ingest.ts
    - apps/api/src/modules/messaging/personal-ingest.int.test.ts
    - packages/db/src/personal-whatsapp-schema.int.test.ts
  modified:
    - packages/contracts/src/messaging-link.ts
    - packages/contracts/src/messaging.test.ts
    - packages/db/src/schema/app.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/rls-isolation.int.test.ts
    - apps/api/src/modules/messaging/whatsapp.ts
    - apps/api/src/modules/messaging/testing-whatsapp.ts
decisions:
  - "Phase 34 migration folder is 20270102090000_personal_whatsapp (head was 20270101095500_grandfathered_admissions on this branch, origin/main and origin/staging)"
  - "A personal link needs the owner's messaging.personal right at start and every renewal"
  - "A personal message row is keyed by provider id and author; a revoke leaves an invisible tombstone so a later copy by the same author cannot restore it"
  - "A group sender is keyed by its lid when the worker reports the pn/lid mapping, else by the phone id; stored rows are reconciled to the lid"
  - "Message and chat timestamps are clamped to now before retention is applied"
metrics:
  duration: "about 95 minutes"
  completed: 2026-12-28
actuals:
  tokens: 29000
  tasks: 2
  commits: 5
---

# Phase 34 Plan 01: Personal frames, the migration and owner-only ingest Summary

A synthetic WhatsApp worker sends one personal message frame through the real API controller. It lands as one row in `messaging_personal_messages` that only the link's owner can read. The plan's whole data model ships in one migration. All five personal tables are owner-only, with a tested isolation matrix, and the ingest re-checks the stored allowlist, the owner's right, the author and the clock.

## What was built

- **Contracts** (`messaging-link.ts`): this file adds `PersonalJid` (personal and lid ids plus `@g.us` groups; never status or newsletter ids), `PersonalScope`, `PersonalText`, `PersonalChat`, `PersonalPermit` and `PAIR_CODE_WINDOW_MS = 170_000`. The `start` frame gains optional `mode: "personal"`, `scope` and `phone`, and `phone` and `scope` are accepted only together with `mode`. It also adds the `scope`, `fetch_history`, `chats`, `personal`, `history_done`, `code` and `personal_send` frames. `MessagingLease` and the grant HMAC are unchanged.
- **Migration `20270102090000_personal_whatsapp`** (chained after `20270101095500_grandfathered_admissions`; `prevIds` = `b84d9679-…`; snapshot id `30d24a83-ed4a-423a-a324-70ae8ff8508e`):
  - `messaging_links` accepts mode `personal`. It gains `owner_user_id`, the `messaging_link_personal` check (owner if and only if personal; personal only on WhatsApp), the unique partial index `messaging_personal_owner_uq` and a unique `(org, id, owner)` target, so children cannot attach to another member's link.
  - It creates six new tables. A generated `search` tsvector (`app.ocw_simple`) with a GIN index is hand-written at the end of the SQL, like `messages.search_tsv`.
  - `automations` gains `source_kind` (`personal_whatsapp`), and the fan-out check is widened to `dm` for that source. The `message_cards` kind check now includes `whatsapp`.
- **post-migrate.sql**:
  - The five personal tables get an owner pair. Expired messages and tombstones are hidden by the RESTRICTIVE policy.
  - `messaging_links` gets a RESTRICTIVE owner clause: other members cannot see a personal link, and user-less controller reads still can.
  - `messaging_operators` also admits the personal link's owner.
  - `messaging_monotone`: the owner is immutable, and a personal fingerprint can be released only when the link is unclaimed and disconnected.
  - Column grants on messages cover only `body, expires_at, edited_at, sender_handle`. TRUNCATE is revoked on all new tables.
  - It adds the four SECURITY DEFINER functions and two triggers.
- **API**: `personal-ingest.ts` does all of its writes as the owner. `whatsapp.ts` validates personal links against the owner instead of the org operator ACL. It answers `ready` with `mode` and the stored scope, and routes `chats`, `personal` and `history_done` (personal links only, after verification). Personal links cannot send `direct` frames. The controller takes an optional renewal interval, used only by tests.

## TDD record (RED observed before GREEN)

| Case | RED | GREEN |
|---|---|---|
| contracts: PersonalJid, start modes and phone, frame bounds | 3 failed | d46f9f116 |
| tracer + scope, edit, revoke, dedupe, chats, org-link refusal | 4 failed ("No synthetic worker" once the frames were refused) | d46f9f116 |
| messaging.personal deny refuses start and renewal | 1 failed (fixture never reached `attention`) | 8cfb44d73 |
| author binding, timestamp clamp, tombstones; participant contract | 4 failed | a82bc5d9a |
| forged early delete, phone id and lid as one author; alias contract | 3 failed | d39b23839 |
| Task 2 matrix: monotone, retention trim, purges, draft erase, due sweep | 5 failed (3 owner/switch/check cases already passed on the Task 1 policies) | 69d150919 |

## Verification

- `pnpm exec vitest run packages/contracts/src/messaging.test.ts apps/api/src/modules/messaging/personal-ingest.int.test.ts apps/api/src/modules/messaging/whatsapp-ingress.int.test.ts`: passes (personal-ingest: 10 cases).
- `pnpm exec vitest run packages/db/src/personal-whatsapp-schema.int.test.ts packages/db/src/rls-isolation.int.test.ts packages/db/src/messaging-schema.int.test.ts packages/db/src/messaging-security.int.test.ts`: passes (rls-isolation 63/63, schema 8/8).
- Messaging regressions also pass: `whatsapp`, `whatsapp-send`, `key-store`, `credentials`, `accounts`, `recovery` and `qr` int tests.
- `pnpm --filter @ocw/{contracts,db,api,messaging-whatsapp} typecheck`: clean.
- Not run: `pnpm verify` (focused checks only, as the shared execution rules ask).

## Deviations from Plan

### Security fixes requested by the coordinator (security review)

1. **[Rule 2] `messaging.personal` gate** (8cfb44d73): `personalAllowed(tx, perms, l)` checks `messaging.personal` for the owner, so a module-access deny or the Bots switch ends a live link. An int test shows that a deny refuses both start and renewal.
2. **[Rule 2] Edits and deletes are bound to their author** (a82bc5d9a): the WHERE clause now requires `fromMe` to be equal. Group messages carry `participant`, and the API stores only its HMAC as `sender_handle`. A group message from someone else that arrives without a sender is dropped.
3. **[Rule 1] Timestamps are clamped** (a82bc5d9a): the ingest uses `at = min(now, m.at)` for `sent_at`, `expires_at` and `last_at`. `ingestChats` clamps `lastAt` too.
4. **[Rule 1] A revoked message cannot come back** (a82bc5d9a): a revoke deletes the row and inserts a tombstone (`revoked_at`, with body and sender name null) with the same expiry. RLS hides tombstones, so edits skip them and a later copy hits `onConflictDoNothing`.
5. **[Rule 1] Tombstones block only the same author** (d39b23839): `messaging_personal_message_once` is now `UNIQUE NULLS NOT DISTINCT (org, chat_id, provider_key, from_me, sender_handle)`. A forged early delete no longer suppresses the real message.
6. **[Rule 1] One identity per sender** (d39b23839): `PersonalText.participantAlias` carries the sender's other id (one phone id and one lid). The handle is the lid's when it is known, edits and deletes match either id, and rows stored under the phone id are moved to the lid. This needs `sender_handle` in the column UPDATE grant.

### Other deviations

- **[Rule 3] The test lease window is 80 s**: the broker grant accepts at most 92 s ahead, so the plan's 10-minute seed would refuse every grant.
- **[Rule 3] Constraint rename**: `messaging_personal`'s unique constraint is `messaging_personal_one_per_owner`, because its first name collided with the `messaging_personal_owner_uq` index on links.
- **[Rule 3] rls-isolation generic copy**: the copy-insert now skips `GENERATED ALWAYS AS IDENTITY` columns (`a.attidentity <> 'a'`). `messaging_personal_messages.seq` is the first such column, and the copy is meant to include only writable columns.
- **Ordering**: Task 1 already applied the owner pair to all five personal tables (one loop). Task 2 added the functions, triggers, monotone and operators changes and the matrix.
- The card kind check lives on `message_cards` (the plan called it `agent_cards`).
- `purge_personal_whatsapp_of` keeps the settings row and the link (the API fences the link). It runs only in the caller's organization, and only for the member themselves, a user-less job or a deactivated member.
- `purge_expired_personal_messages` erases the text of drafts in `pending`, `queued`, `refused` or `cancelled` that are older than 60 minutes. A send job must treat a null body as refused.

### Snapshot regeneration (you need to act on this)

I regenerated `20270102090000_personal_whatsapp/snapshot.json` twice after 34-02 had copied it: once for `sender_handle` and `revoked_at`, and once for the author-keyed unique. Each time I put back the original snapshot id `30d24a83-…`, so the `prevIds` of 34-02's `20270102091000_personal_whatsapp_bots_off_backfill` still resolve. **That backfill snapshot's `ddl` is now stale**: it lacks the two columns and the new unique key. 34-02's owner needs to copy the `ddl` from my snapshot into theirs, keeping their `id` and `prevIds`. Otherwise the next `drizzle-kit generate` will emit these changes again. While generating, I moved their folder out of `packages/db/drizzle` for a moment and put it back unchanged.

## Worker hand-off (plan 34-06)

- The API now enforces `participant` and `participantAlias`. The worker must take `fromMe` and `participant` from the **envelope** of an edit or revoke event, never from the embedded target key. It must send the lid as `participant` when it knows the pn/lid mapping, with the phone id as `participantAlias`.
- **Remaining gap**: if a revoke arrives without the mapping (phone id only) and the message later arrives keyed by its lid, the tombstone does not match. Tombstones are invisible to the owner transaction, so they are never reconciled. Sending mappings early, before any message, avoids this.
- The org-path parsing (`observeIncoming`, `MessagingJid`) is unchanged.

## Known Stubs

None. `fetch_history`, `scope`, `code` and `personal_send` are contract-only in this plan; their senders and handlers come in later plans (06, 07 and 11).

## Threat Flags

| Flag | File | Description |
|------|------|-------------|
| threat_flag: definer-function | packages/db/sql/post-migrate.sql | `purge_personal_whatsapp_of` deletes another member's rows only in the caller's tenant, and only as that member, user-less or after deactivation; the remaining definer functions return ids or counts (T-34-01-07 accepted). |

## Self-Check: PASSED

- All five key files exist; commits d46f9f116, 8cfb44d73, a82bc5d9a, d39b23839 and 69d150919 are in `git log`.

## Security follow-up: alias reconciliation could bring a deleted message back (MEDIUM)

**Finding.** The ingest moved a group sender's rows from the phone id handle to the lid handle with an UPDATE ... NOT EXISTS under RLS. The owner's RESTRICTIVE policy hides tombstones, so tombstones never moved and the NOT EXISTS check never saw them. A message revoked under one id could come back readable under the other. This also closes the "Remaining gap" in the worker hand-off above.

**Fix** (04f9080a3):

- **`app.personal_sender(p_link, p_phone, p_lid, p_chat, p_provider_key, p_from_me)`**: a SECURITY DEFINER function in the guarded Phase 34 block at the end of `post-migrate.sql`. It sets `search_path`, accepts only the link's owner (an active member) in `app.current_org` and only on a chat of that link (`personal_sender_denied` otherwise), checks that every handle is hex64 (`personal_sender_invalid`), and grants EXECUTE to `ocw_app` only. For one link it:
  - stores the phone → lid pair. The newest lid wins, and a phone id alone resolves through the stored pair;
  - keeps one row per message (chat, provider key, from_me) across the author's known handles. A tombstone wins over a readable copy, then the lid's own row wins, and the other rows are deleted;
  - moves the remaining rows, tombstones included, to the lid;
  - returns the canonical handle and whether the message is a tombstone for that author. Ingest then skips the add, edit or second revoke.
- **Migration `20270102092000_personal_whatsapp_sender_aliases`** (chained on `9cf986ad-…`, snapshot id `c7978b5b-fefc-47cf-8e73-8af89088b8a8`): `messaging_personal_aliases (organization_id, link_id, owner_user_id, alias_handle, canonical_handle)`. It stores HMAC handles only, has a PK on (org, link, alias), FKs to the personal link and to the member (cascade) and a hex64 check, plus the partial index `messaging_personal_messages_sender_idx (org, link_id, sender_handle)`. `drizzle-kit generate` reports no drift afterwards.
- **Grants and policies:**
  - The alias table gets the same owner pair as the other personal tables: PERMISSIVE tenant AND owner, plus RESTRICTIVE owner.
  - `ocw_app` loses INSERT, UPDATE and TRUNCATE on aliases, so the mapping is written only through the function.
  - `sender_handle` is no longer in the column UPDATE grant on messages.
  - `purge_personal_whatsapp_of` also deletes the member's aliases.
  - The block's guard now also requires the alias table.
- **`personal-ingest.ts`**: `resolveSender` sends only the two handles to the function. The edit and revoke WHERE clause matches the canonical handle, and an item that is already revoked is skipped.

**TDD:**

| Case | RED | GREEN |
|---|---|---|
| Ingest: revoked under the phone id, then the lid is learned (add→revoke, and revoke→add) | 2 failed (the copy came back) | 04f9080a3 |
| Ingest: revoked under the lid blocks a later phone-only copy (revoke→add, and add→revoke) | 2 failed | 04f9080a3 |
| Ingest: lid-only copy + phone-only delete are reconciled once the mapping arrives; the mapping stores no raw id | 1 failed | 04f9080a3 |
| Schema: `personal_sender` refused for another member, an admin, user-less, another tenant and another member's chat; bad handles refused; no direct alias writes; tombstone-first reconcile; phone-only resolves to the lid | written before the migration (relation missing) | 04f9080a3 |

**Verification (focused, local):**

- `personal-ingest.int.test.ts`: 15/15 (5 new).
- `personal-whatsapp-schema.int.test.ts`: 9/9. This includes the new function test, and the alias table is now in the owner-only matrix and the member purge.
- `rls-isolation.int.test.ts`: 63/63. The alias table is in `PERSONAL_WHATSAPP_TABLES`, is seeded, and is in `noDirectInsert`.
- `upgrade.int.test.ts`: 56/56. The new migration is in `HEAD_ONLY` and in the migration-list assertion.
- The `@ocw/db` typecheck is clean, and `@ocw/api` has no errors in the touched files. The only error is in `personal-pair-code.int.test.ts`, which belongs to the parallel 34-06 work.
- All of these ran in the shared main checkout. `pnpm verify` was not run.
