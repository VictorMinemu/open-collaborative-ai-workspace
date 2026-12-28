---
phase: 34-personal-whatsapp-for-alter
plan: "07"
subsystem: messaging
status: complete
tags: [whatsapp, personal, pairing, privacy, rls, admin-switch]
requires:
  - phase: 34-01
    provides: personal links, messaging_org_settings, messaging_personal, purge_personal_whatsapp_of, the code frame, PAIR_CODE_WINDOW_MS
  - phase: 34-02
    provides: the messaging.personal grain
  - phase: 34-06
    provides: the worker's pairing code (start.phone → one code frame)
provides:
  - "@ocw/contracts personal-whatsapp.ts: status, link view, link request, pair and pair-code requests (number normalised, never echoed), challenge, code read and frame, disconnect result, scope request, chats query and page, settings patch, send view, draft edit, admin settings"
  - "personal-state.ts: personalSwitch, personalAccess(d, tx, userId) → ok | not_enabled | not_allowed | not_member, personalLinkAllowed, loadPersonalLink, personalLinkView, personalStatus, PERSONAL_SYNC_JOB and requestPersonalSync (ids-only job)"
  - "personal-routes.ts: GET /me/whatsapp, POST /me/whatsapp/link, /pair, /pair-code, /qr, /code, /pair/cancel, /disconnect; personalRefusal and asAllowedOwner"
  - "personal-settings.ts: GET and PUT /messaging/personal-settings (messaging.manage, expectedRevision, count only, switch-off pauses running personal workers)"
  - "PairingFrames: a method and a one-time number per pending pairing (takePhone), publishCode and consumeCode"
  - "controller: personal links validated through personalAccess, the number in the ready answer once, the code frame, attention reasons already_linked and no_device_slot, an owner-only logout notice"
  - "the messaging.personal.sync queue in the job catalog"
affects: [34-10, 34-11, 34-12, 34-13, 34-14, 34-15, 34-16, 34-17, 34-18, 34-19, 34-20]
tech-stack:
  added: []
  patterns:
    - "Every /me/whatsapp route resolves the link from the signed-in member only, runs as that member and makes a resolver decision (org.read) for the authz registry"
    - "A secret-bearing body uses attachValidation and answers a fixed sentence, so schema issues never quote the input"
    - "Admin counts over owner-only rows run in a separate user-less transaction (the restrictive link policy hides personal links from the admin)"
key-files:
  created:
    - packages/contracts/src/personal-whatsapp.ts
    - packages/contracts/src/personal-whatsapp.test.ts
    - apps/api/src/modules/messaging/personal-state.ts
    - apps/api/src/modules/messaging/personal-routes.ts
    - apps/api/src/modules/messaging/personal-settings.ts
    - apps/api/src/modules/messaging/personal-link.int.test.ts
    - apps/api/src/modules/messaging/personal-pair-code.int.test.ts
    - apps/api/src/modules/messaging/personal-pair-limits.ts
  modified:
    - packages/contracts/src/index.ts
    - apps/api/src/lib/rate-limit-store.ts
    - apps/api/src/modules/messaging/qr.ts
    - apps/api/src/modules/messaging/whatsapp.ts
    - apps/api/src/modules/messaging/index.ts
    - apps/api/src/modules/messaging/testing-whatsapp.ts
    - apps/api/src/lib/jobs.ts
    - packages/db/src/jobs-schema.ts
decisions:
  - "linkedCount counts the organization's personal links that are not disconnected (a member who set it up counts before pairing)"
  - "Turning the switch off stops each running personal worker and fences its lease as paused; nothing is deleted and nothing is revoked on the phone"
  - "A personal companion that WhatsApp logs out before it was ever verified (link still pairing) is reported as no_device_slot; a logout of a working link stays logout and notifies the owner"
  - "A refused identity on a personal link is already_linked unless the link holds another number's fingerprint (then different_account); the member is never told where"
  - "The logout notice uses the existing agent.notice kind with a fixed body (no agent id): a dedicated kind needs a notices check-constraint migration"
  - "Disconnect always asks the worker to revoke, clears the fingerprint and masked number so the same row can link another number, and works whatever the switch or grain say"
  - "The pairing code is readable by the starting session as long as it is usable (not burned on first read); only the pairing start is audited"
metrics:
  duration: "about 45 minutes"
  completed: 2026-12-28
actuals:
  tokens: 25000
  tasks: 2
  commits: 7
---

# Phase 34 Plan 07: The org switch, the member link, QR and code pairing, and disconnect Summary

An admin turns personal WhatsApp on for the organization (off by default) and sees only how many members linked. A member with `messaging.personal` acknowledges the risk, links by QR or by pairing code, and disconnects completely. The number they type reaches the worker's `start` frame once and nothing else: a scan of every app text and JSON column, the audit, pg-boss jobs, the captured logs and the responses finds no 7-digit run of it.

## What was built

- **Contracts** (`personal-whatsapp.ts`, exported from the barrel): every personal DTO. No response schema has a phone or chat id field (tested on the JSON schemas). `PersonalPhone` removes spaces, dots, dashes and one leading `+`, then needs 7 to 15 digits without a leading zero. Its issues never quote the input.
- **personal-state.ts**: `personalAccess` checks the active member, the switch and the resolver's `messaging.personal`. `personalLinkAllowed` adds the link shape and the owner's own risk decision. The controller now uses it in place of `personalAllowed`. It also holds the owner-only status view and `requestPersonalSync`, which sends `{ organizationId, linkId, reason }` with a 60 s singleton per link and reason. Its worker comes in plan 10.
- **Routes** (`/me/whatsapp`): the status and link routes (one reused row, with retention and risk by the owner, audited `messaging.personal_link_created`), then the QR and code pair routes, `/qr`, `/code`, `/pair/cancel` and `/disconnect`. Every POST checks the trusted origin. Each route reads the link from the session; another member or an admin gets 404. Disconnect fences the link, releases the fingerprint, clears the credentials as the owner and calls `app.purge_personal_whatsapp_of`. It audits `messaging.personal_disconnected` and answers `revoked` or `unconfirmed`.
- **Admin switch** (`/messaging/personal-settings`): needs `messaging.manage` and `expectedRevision` (409 when stale). It audits `messaging.personal_switch_changed` with `{ enabled }` and answers `{ enabled, revision, available, linkedCount }`.
- **PairingFrames / controller**: a code pairing lasts `PAIR_CODE_WINDOW_MS`. `takePhone` empties the slot, and cancel or expiry drops the number too. The worker's `code` frame is accepted only from a personal pairing session.

## TDD record (RED observed before GREEN)

| Task | RED | GREEN |
|---|---|---|
| 1: DTOs, access, link, status, switch | contracts: module missing; personal-link.int: 5/5 failed (404) | 1806ce896 (contracts 7/7, personal-link 5/5) |
| 2: pairing, controller, disconnect | personal-pair-code.int: 7 of 8 failed (the scan passed with nothing written yet) | 6abbdc66e (8/8) |

## Verification

- `pnpm exec vitest run` on personal-pair-code, personal-link, qr, whatsapp, personal-ingest, whatsapp-ingress, whatsapp-send, recovery and accounts int tests, plus the contracts personal-whatsapp and api lib/jobs unit tests: 11 files, 97 tests, all passing. The existing qr.int and whatsapp.int suites pass unchanged.
- `packages/db` delg-jobs.int and background-contracts tests pass (the queue catalog grew by one).
- `pnpm --filter @ocw/api typecheck`, `@ocw/contracts` and `@ocw/db` typecheck: clean. Biome on the touched files: no errors.
- Not run: `pnpm verify` (focused checks only, per the shared execution rules).

## Deviations from Plan

### Auto-fixed Issues

1. **[Rule 3 - Blocking] The job catalog needed the new queue.** `requestPersonalSync` cannot send to a queue that is not in `JOB_QUEUE_NAMES` (`packages/db/src/jobs-schema.ts`) and `JOB_QUEUES` (`apps/api/src/lib/jobs.ts`). I added `messaging.personal.sync` with an ids-only schema: organization, link and a closed reason. Neither file is in the plan's list, and no other phase 34 plan owns them. Commit 1806ce896.
2. **[Rule 3 - Blocking] The authz registry needs a resolver decision.** Strict mode returns 500 when a user route sends a 2xx without one. Every `/me/whatsapp` route now calls `assertCan(req, tx, "org.read")` before `personalAccess`. Commit 1806ce896.
3. **[Rule 2 - Missing critical] The switch-off pause.** `connections.stop` alone leaves the lease and status in the row, because `stop()` skips `ended()`. Switching off now also fences each stopped personal link as `paused` in a user-less transaction. Nothing is deleted. Commit 1806ce896.

### Other deviations

- **Logout notice kind:** this uses `agent.notice` with a fixed body and no agent. A dedicated kind would need `NOTICE_KINDS`, the `notices_kind_check` migration and `app.insert_notice` (post-migrate.sql, owned elsewhere right now).
- **`no_device_slot` detection:** the worker has no dedicated close reason (`MessagingCloseReason` is in `messaging-link.ts`, not this plan's file). The controller infers it from a `logout` close while the link is still `pairing`. Once WhatsApp has accepted the device, the same close is a real logout.
- **Request logging:** nothing changed. The API's request serializer already logs only the method and URL, never a body. None of the routes puts the number in a URL. The scan proves the captured debug-level log lines hold no 7-digit run of the number.
- `PersonalLinkView` adds `settingsRevision` (the `messaging_personal` revision), which plan 15's scope and settings routes need. It also adds `suggest`, needed for the card's suggestion state.

## Coordinator security fix: limits on pairing by code

A security review flagged that `/me/whatsapp/pair-code` had no rate limit. Each call makes WhatsApp send a pairing notification to the number given, so the route could be used to harass someone or to phish with pairing codes. Fix commit 0100ceeac. The tests were written first and failed 5 times before the wiring.

- **Per member:** 5 requests per 10 minutes through the repo's route limiter (`config.rateLimit`, `preHandler` hook, key `whatsapp-pair-code:<userId>`). The route has its own `config` object and `onRequest` array. Every request counts, including refused ones.
- **Cooldown:** 60 s in Redis (`ocw:wa-pair:cooldown:<org>:<user>`), 429 `pair_cooldown`. `/pair/cancel` does not clear it, so cancelling and retrying gets nothing.
- **Distinct numbers:** at most 3 per member per 24 h, 429 `pair_numbers_limit`. They are counted as a Redis set of keyed HMACs (`opaque(core, "pair-number", org, user, phone)`, keyed with `OCW_ENCRYPTION_KEY`) with a 24 h TTL. Repeating a number already in the set is allowed. The number itself is never stored.
- **Per organization:** 30 code pairings per 10 minutes, 429 `pair_org_limit`.
- The admission checks run in one atomic Lua script in `personal-pair-limits.ts`, after the `messaging.personal` gate and before the lease. A refusal leaves the link untouched. A Redis error answers 503 `pairing_unavailable`, so the check fails closed.
- An explicit `writer_busy` 409 now refuses a second pairing while a worker connection is still active.
- The never-stored test now also scans every Redis key and its string, set and hash values, and it confirms that the `ocw:wa-pair:` keys exist. It passes: only digests are stored.
- Verification: `personal-pair-code` (12 tests) and `personal-link` passed 17/17; `qr`, `whatsapp` and `personal-ingest` passed 20/20; the `@ocw/api` typecheck is clean, and Biome reports no issues in the 3 files.

### Follow-up: a bounded Redis wait and caps per number

Fix commit 69766067f, with tests written first. Four new tests failed before the change, and the hang test timed out.

- **Bounded and outside the lock:** `admitPairCode` throws 503 `pairing_unavailable` before it sends anything when the Redis client is not ready. Otherwise it races the script against `answered()` from `lib/rate-limit-store.ts`, now exported, with the shared 250 ms. The route runs the same checks (`messaging.personal` gate, worker, retention, linked, writer) in a read-only pass with no row lock. It then admits in Redis outside any transaction, and only then opens the transaction that locks the link, where it checks everything again. A late refusal in the locked pass keeps the recorded counts, so the limits only get stricter. A script that times out may still run late, which also only makes the limits stricter.
- **Per number:** at most 3 accepted requests per number per 24 h, across every member and organization. 429 `pair_target_limit`. The key is `ocw:wa-pair:target:<opaque(core, "pair-target", phone)>`, bound to no member, and it holds only a count.
- **Per member and day:** at most 6 accepted requests in 24 h, 429 `pair_daily_limit`, repeated numbers included. It is 6, not 10, because 3 numbers × 3 requests per number already caps a member at 9, so 10 could never be reached.
- The single Lua script checks the cooldown, the member's numbers, the target number, the member's day and the organization before it records anything. The organization window is now check-then-record as well, so a refused request leaves every counter untouched.
- **Tests:** the per-number cap across 4 members, with the 4th refused and nothing recorded for it; the per-member daily cap on a number already tried; 503 when the client is not ready; and 503 within 2 s when Redis hangs, with the link row lockable meanwhile (`for update nowait` succeeds). The Redis scan for the number still passes.
- **Verification:** `personal-pair-code` (16 tests), `personal-link`, `qr` and `whatsapp` passed 26/26, and `rate-limit-store.int` passed 6/6. Biome is clean on the 4 files. The `@ocw/api` typecheck is clean for these files. The errors it still shows are in files other plans running in this tree are working on (`personal-window`, `personal-retention`, `testing-whatsapp`), which this plan did not touch.

## Known Stubs

None. `requestPersonalSync` has no caller yet; plans 10 and 11 call it and register its worker.

## Threat Flags

| Flag | File | Description |
|------|------|-------------|
| threat_flag: user-less read | apps/api/src/modules/messaging/personal-settings.ts | The admin's count and the switch-off pause read personal links user-less, tenant-scoped. Only a count goes back to the admin, and the pause touches only the lease columns. |

## Self-Check: PASSED

- Created files exist: personal-whatsapp.ts and its test, personal-state.ts, personal-routes.ts, personal-settings.ts, personal-link.int.test.ts, personal-pair-code.int.test.ts.
- Commits are in `git log`: 4015b2655 (test), 1806ce896 (feat), 6b465efae (test), 6abbdc66e (feat), 0100ceeac (fix: pairing-code limits), 69766067f (fix: bounded admission, per-number and per-member-day caps).
- personal-pair-limits.ts exists.
