---
phase: 34-personal-whatsapp-for-alter
plan: "08"
subsystem: messaging
status: complete
tags: [whatsapp, personal, access, key-store, retention]
requires: ["34-01"]
provides:
  - "orgLinkOnly / lockOrgLink in access.ts: the org choke point answering 404 for a personal link"
  - "accountTx refuses personal links, so every ADR-0070 account, lifecycle, routing, profile and Telegram route does"
  - "mode <> 'personal' filters on the accounts list, the inbox list and consents; thread detail refuses a personal link"
  - "maintainAccount skips personal links; the messaging.tick enqueues no maintain job for one"
  - "PERSONAL_RECEIPTS_KEPT = 64: personal key batches prune receipts in the same transaction and write no per-batch audit"
affects: [34-10, 34-21]
tech-stack:
  added: []
  patterns:
    - "One org-link guard (lockOrgLink) behind accountTx instead of a filter per route"
key-files:
  created: []
  modified:
    - apps/api/src/modules/messaging/access.ts
    - apps/api/src/modules/messaging/accounts.ts
    - apps/api/src/modules/messaging/inbox.ts
    - apps/api/src/modules/messaging/profiles.ts
    - apps/api/src/modules/messaging/retention.ts
    - apps/api/src/modules/messaging/key-store.ts
    - apps/api/src/modules/messaging/accounts.int.test.ts
    - apps/api/src/modules/messaging/key-store.int.test.ts
decisions:
  - "A personal link is refused as 404 (not 403) on org routes, for owners and admins alike, even with an ACL grant on it"
  - "The tick filters personal links in the API (one mode read per due row), since app.messaging_due lives in post-migrate.sql"
  - "Personal key batches keep the 64 newest receipts; a replay of a pruned older batch fails like any unexpected revision"
metrics:
  duration: "about 20 minutes"
  completed: 2026-12-28
actuals:
  tokens: 4400
  tasks: 2
  commits: 4
---

# Phase 34 Plan 08: Org routes exclude personal links, bounded receipts Summary

The organization's messaging surfaces cannot see or touch a member's personal WhatsApp link. A personal link id now answers 404 on every ADR-0070 route, and org maintenance never processes it. Personal key churn keeps at most 64 receipts per link and writes no per-batch audit row.

## What was built

- **access.ts**: `orgLinkOnly(l)` throws `notFound()` for `mode = 'personal'`, and `lockOrgLink(tx, id)` wraps `lockLink`. `accountTx` now locks through `lockOrgLink`, so one refusal covers these routes:
  - account `GET` and `PATCH`
  - `pair`, `pair/cancel`, `qr`, `reconnect` and `disconnect`
  - routing `GET`, `PATCH` and `preview`
  - profiles, `automatic` and `allowance`
  - the Telegram routes
- **accounts.ts**: the list adds `where mode <> 'personal'`.
- **inbox.ts**: the list joins links on `mode <> 'personal'`, and `GET /messaging/threads/:id` passes the locked link through `orgLinkOnly`.
- **profiles.ts**: `/messaging/consents` joins links on `mode <> 'personal'`. The consent decision locks through `lockOrgLink`.
- **routing-routes.ts**: no edit was needed. Every route goes through `accountTx`.
- **retention.ts**: `maintainAccount` returns before any lease, text, thread, assignment or recovery work on a personal link. The `messaging.tick` reads the due link's mode and enqueues no `messaging.maintain` job for a personal link.
- **key-store.ts**: there is a new `PERSONAL_RECEIPTS_KEPT = 64`. For a personal link, `writeKeys` keeps the receipt insert, calls `app.prune_messaging_key_receipts(linkId, 64)` in the same transaction and returns before the `messaging.keys_committed` audit. Org links are unchanged.

## TDD record (RED observed before GREEN)

| Case | RED | GREEN |
|---|---|---|
| admin who owns a personal link (and holds an operator/dispatcher/inbox grant on it): list, 13 account/lifecycle/routing/profile calls, inbox list and thread detail | `GET /messaging/accounts` answered **500**: the personal row broke the org list's response | 127447c5a |
| maintenance on an org link and a personal link with expired leases | personal link went to `attention`/`lease_expired`, revision 2 | 127447c5a |
| 300 personal key batches → ≤ 64 receipts, 0 audits, replay of the newest recognised | `PERSONAL_RECEIPTS_KEPT` undefined | 9e27424a8 |
| 3 org batches → 3 receipts, 3 audits | passed (baseline that must stay unchanged) | 9e27424a8 |

## Verification

- Task 1: `pnpm exec vitest run` on the accounts, access, inbox, routing-routes, profiles and retention int tests: 6 files, 12 tests passed.
- Task 2: the key-store and credentials int tests: 2 files, 6 tests passed.
- Regressions: the whatsapp, qr, recovery, telegram, handoff, personal-ingest, account-acl and whatsapp-ingress int tests: 8 files, 24 tests passed.
- `pnpm --filter @ocw/api typecheck`: clean. A first run failed only in another executor's in-flight `personal-read.int.test.ts`, whose module did not exist yet. The rerun was clean.
- The acceptance greps show the exclusions in `access.ts`, `accounts.ts` and `retention.ts`, and the bound in `key-store.ts`.
- Not run: `pnpm verify`, per the shared execution rules (focused checks only).

## Deviations from Plan

- **[Rule 1 - Bug] A 500 on the org accounts list.** Before this plan, once an admin owned a personal link, `GET /messaging/accounts` failed with a 500. RLS lets the owner see the row, but the org response cannot serialize it. The list filter fixes this, and the RED case records the failure.
- **`access()` is unchanged.** It returns org-wide rights and takes no link. The refusal lives in `accountTx` and in the new `orgLinkOnly` / `lockOrgLink`.
- **Tick filter in the API.** `app.messaging_due` lives in `post-migrate.sql`, which this plan must not touch. Instead, the tick reads the mode of each due link before it enqueues a job.
- **Tests live in `accounts.int.test.ts` only**, as the plan's file list says. The inbox, routing and profile 404 cases are there too, not in their own suites.

## Notes for later plans

- `lockThread` in `handoff.ts` (handoff, replies) is not guarded, because the file is outside this plan. Today no thread can exist on a personal link: the controller refuses `direct` frames, and personal messages live in the personal tables. If that changes, route `lockThread` through `orgLinkOnly`.
- Plan 10 owns personal lease expiry, windows and purge, because org maintenance no longer fences an expired personal lease. Plan 10 also owns the one audit per sync window with the batch count, which replaces the per-batch `messaging.keys_committed`.
- A replay of a pruned older batch (more than 64 revisions back) is refused, and the link goes to `attention`/`key_state`, the same as any unexpected revision. A worker replays only the batch whose ack it lost.

## Known Stubs

None.

## Self-Check: PASSED

- The modified files exist. The commits 2f9090fda, 127447c5a, 14254c496 and 9e27424a8 are in `git log`.
