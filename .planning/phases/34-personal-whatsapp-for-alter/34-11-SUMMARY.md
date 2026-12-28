---
phase: 34-personal-whatsapp-for-alter
plan: "11"
subsystem: messaging
status: complete
tags: [whatsapp, personal, retention, deactivation, jobs]
requires:
  - phase: 34-01
    provides: app.messaging_personal_due, app.purge_expired_personal_messages, app.purge_personal_whatsapp_of (aliases included)
  - phase: 34-07
    provides: PERSONAL_SYNC_JOB, requestPersonalSync, the disconnect pattern (fence, release, clear credentials)
  - phase: 34-08
    provides: the org tick skips personal links
provides:
  - "personal-retention.ts: runPersonalTick, registerPersonalMaintenance, createPersonalPurge"
  - "the messaging.personal.tick queue (Empty) in JOB_QUEUES, TickQueue and JOB_QUEUE_NAMES"
  - "core.personalWhatsAppPurge(tx, userId) → { linkId, stop() }, called by the deactivation route after savedFilesPurge"
affects: [34-10, 34-13]
tech-stack:
  added: []
  patterns:
    - "A user-less tick reaches owner-only rows only through definer functions; a per-link owner read uses a transaction-local app.user_id lens"
    - "The deactivation purge runs the definer purge as the admin, then fences the one returned link user-less (the departed owner can no longer act)"
key-files:
  created:
    - apps/api/src/modules/messaging/personal-retention.ts
    - apps/api/src/modules/messaging/personal-retention.int.test.ts
  modified:
    - apps/api/src/modules/messaging/retention.ts
    - apps/api/src/core.ts
    - apps/api/src/modules/organization/members.ts
    - apps/api/src/lib/jobs.ts
    - packages/db/src/jobs-schema.ts
key-decisions:
  - "The tick picks reason history when the owner's settings say history is pending, else follow_up; one job per due link (requestPersonalSync's 60 s singleton per link and reason)"
  - "Deactivation fences the link user-less, scoped to the link id the definer purge returned and checked to be that member's personal link: the credentials policy admits only an active owner and the link policy hides it from the admin"
  - "Deactivation records its own messaging.personal_purged audit row (link id, userId); member.deactivated keeps its { userId } metadata"
requirements-completed: [PWA-04, PWA-05]
duration: 25min
completed: 2026-12-28
actuals:
  tokens: 8300
  tasks: 2
  commits: 4
---

# Phase 34 Plan 11: Retention purge, follow-up sync scheduling and the purge on deactivation Summary

Every minute, personal WhatsApp text past its retention and stale draft text are purged, and due follow-ups get an ids-only sync job. A deactivated member's personal WhatsApp is deleted in the deactivation transaction, and their worker is logged out after commit.

## What was built

- **`messaging.personal.tick`** (every minute, user-less):
  - It calls `app.purge_expired_personal_messages()` and logs the counts only.
  - It then calls `app.messaging_personal_due(100)` and sends one `messaging.personal.sync` per row in that row's own tenant, with the payload `{ organizationId, linkId, reason }`.
  - The reason is `history` when the owner's `history_state` is `pending`. That row is owner-only, so the tick reads it through a transaction-local owner lens. Otherwise the reason is `follow_up`.
  - A failure in one tenant is logged by error name and skipped.
  - `registerMaintenance` calls `registerPersonalMaintenance`.
- **`core.personalWhatsAppPurge`** is set by `registerPersonalMaintenance`. `members.ts` calls it right after `savedFilesPurge` and runs `stop` after commit only when a link existed. The hook:
  1. Runs `app.purge_personal_whatsapp_of(org, user)` in the admin's deactivation transaction. This removes chats, messages (tombstones included), cursors, drafts, aliases and chat addresses.
  2. Fences the returned link, disconnects it and releases the fingerprint and masked number. It also invalidates the link and clears the sealed credentials.
  3. Records `messaging.personal_purged` with ids only.
  4. After commit, `stop` cancels the pairing frames and asks the controller to stop with revoke.

## TDD record

| Cases | RED | GREEN |
| --- | --- | --- |
| Task 1: expired vs live message, 61-minute pending, cancelled and submitted drafts; a due follow-up, a fresh link, pending history in a second organization, ids-only payloads, each job in its tenant | 2/2 failed on assertions against a stub | f5bb08987 → a4678fc43 (2/2) |
| Task 2: a connected link (via the real controller and the synthetic worker) with chat, message, cursor, draft, alias and credential is emptied, disconnected and logged out with revoke; the admin's rows are untouched; the audit carries ids only; a member without a link stops nothing | 2/2 failed (hook unset) | f5b4c1a57 → 4e728e62f (4/4) |

## Verification

- `pnpm exec vitest run` on personal-retention.int, retention.int, organization members.int, keys-deactivation.int and lib/jobs.test: 5 files, 64 tests, all passing.
- Typecheck of `@ocw/api` (`pnpm --filter @ocw/api typecheck`): no errors in this plan's files. The remaining errors come from other plans still in progress: 34-10's `personal-window` (its test and `testing-whatsapp.ts`), the 34-07 follow-up in `personal-pair-code.int.test.ts`, and the 34-13 contracts. I left them alone.
- Biome and the repo Semgrep rules pass on the changed files.

## Deviations from Plan

### Auto-fixed Issues

**1. [Rule 3 - Blocking] The job catalog needed the tick queue.** `schedule` and `work` accept only queues in `JOB_QUEUES` / `TickQueue` (`apps/api/src/lib/jobs.ts`) and `JOB_QUEUE_NAMES` (`packages/db/src/jobs-schema.ts`). I added `messaging.personal.tick` (Empty) after `messaging.personal.sync`. 34-07 did the same for the sync queue. No parallel plan owns these files. Commit a4678fc43.

**2. [Rule 1 - Bug] The link cannot be fenced as the admin or as the departed owner.** The RESTRICTIVE link policy hides a personal link from the admin. The credentials policy admits only an active owner. The link fence and the credential removal therefore run user-less inside the same transaction. They are limited to the link id the definer purge returned, and a guard checks that it is the target member's personal link. Commit 4e728e62f.

**3. `registerMaintenance(d, c)`** now takes the whole `Deps`, not only `{ core }`, because `requestPersonalSync` needs it. The one caller, in `index.ts`, already passes `d`.

## Hand-offs

- **34-10 (sync worker):** the tick sends `messaging.personal.sync` with the reasons `follow_up` and `history`. A worker running after a deactivation will find the link `disconnected`, with its writer and fingerprint cleared.
- **Tests:** `personal-retention.int.test.ts` imports `personalWorker` and `seedPersonalLink` from `testing-whatsapp.ts`, which 34-10 is editing. Keep those two exports.

## Known Stubs

None.

## Threat Flags

None. T-34-11-01, 02 and 03 are mitigated and tested. T-34-11-04 is bounded by the two-minute due window and the 60 s singleton.

## Self-Check: PASSED

- `personal-retention.ts` and `personal-retention.int.test.ts` exist. `grep personalWhatsAppPurge` finds it in `core.ts` and `members.ts`. `grep registerPersonalMaintenance` finds it in `retention.ts`.
- Commits f5bb08987, a4678fc43, f5b4c1a57 and 4e728e62f are in `git log`.
