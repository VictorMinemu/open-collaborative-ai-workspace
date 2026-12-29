---
phase: 34-personal-whatsapp-for-alter
plan: "10"
subsystem: messaging
status: complete
tags: [whatsapp, personal, sync-windows, capacity, pg-boss]
requires:
  - phase: 34-02
    provides: OCW_MESSAGING_PERSONAL_MAX_LIVE (1-1000, default 50)
  - phase: 34-06
    provides: worker personal mode (scope, fetch_history ack or history_done unavailable, history_done per chunk)
  - phase: 34-07
    provides: personalLinkAllowed, PERSONAL_SYNC_JOB, requestPersonalSync, the messaging.personal.sync queue
  - phase: 34-08
    provides: org maintenance skips personal links (lease expiry and the window audit are this plan's)
provides:
  - "personal-window.ts: PersonalWindows (sync, extend, close, pushScope, fetchHistory, ready, live), PersonalBusy, expirePersonalLease, PERSONAL_WINDOW_IDLE_MS (60 s), PERSONAL_HISTORY_PACE_MS (2 s), PERSONAL_HISTORY_PAGE (50), PERSONAL_HISTORY_MAX_PAGES (10), PersonalRef"
  - "Connections.syncPersonal / pushScope / fetchHistory / ready (optional on the interface, always wired by the module)"
  - "messaging.personal.sync worker registered in the messaging module; busy jobs retry 6 times with backoff from 10 s"
  - "controller.windows; createWhatsAppController takes window options (tests)"
  - "synthetic personal worker: drained(), historyDone(), answerFetch(), connects(), times; personalFixture({ windows, module }), handshake()"
affects: [34-11, 34-12, 34-15, 34-16, compose.yaml]
tech-stack:
  added: []
  patterns:
    - "Every personal worker session is a window; a stop is normal and never runs ended()"
    - "Slot reserved synchronously (no await between the cap check and the reservation)"
    - "Window close: stop(false) → fence in a user-less tx with the audit → last_sync_at as the owner"
key-files:
  created:
    - apps/api/src/modules/messaging/personal-window.ts
    - apps/api/src/modules/messaging/personal-window.int.test.ts
  modified:
    - apps/api/src/modules/messaging/whatsapp.ts
    - apps/api/src/modules/messaging/link-lifecycle.ts
    - apps/api/src/modules/messaging/index.ts
    - apps/api/src/modules/messaging/testing-whatsapp.ts
    - apps/api/src/lib/jobs.ts
key-decisions:
  - "The running-worker cap is counted in the controller (one API process, Pitfall 10), not with a DB advisory lock: no cross-tenant lease count exists without a definer function in post-migrate.sql"
  - "A window's idle timer starts at drained and restarts on each history_done; live traffic does not extend it (a busy group would otherwise keep a worker forever)"
  - "A window opened by a sync stops if its worker has not drained in 5 minutes, so a stuck worker never holds a slot"
  - "A denied window (grain, switch off, deactivated owner) ends as paused (revision + 1), like the switch-off pause; an idle window leaves the link connected and its revision unchanged"
  - "fetchHistory takes messaging_personal_chats ids, not chat ids in clear; the ids are opened from their seals as the owner"
  - "While the window fetches history it alone sets history_state; the ingest's per-chunk history_done does not"
metrics:
  duration: "about 45 minutes"
  completed: 2026-12-28
actuals:
  tokens: 13300
  tasks: 2
  commits: 5
---

# Phase 34 Plan 10: Sync windows under the running-worker cap Summary

**Personal WhatsApp workers now run only in short, capped sync windows.** A window stops 60 s after its worker drains if nothing is pending. It stops without revoking the device, fences the lease, leaves the link connected, sets `last_sync_at` and writes one `messaging.personal_window` audit row with counts only. Scope pushes, paced on-demand history and a ready wait all go through the same windows.

## What was built

- **`personal-window.ts`** holds the `PersonalWindows` class, which the controller owns:
  - **`sync(ref, reason)`**, the job's entry point. It checks access again in a user-less transaction each time.
    - A denied grain, the switch turned off or a deactivated owner: `denied`. It starts nothing and closes a running window as `paused`.
    - A running window: `extended`.
    - A connected (or paused) verified link with no worker: it reserves a slot against `OCW_MESSAGING_PERSONAL_MAX_LIVE`, acquires the lease and starts the worker (`opened`).
    - At the cap it throws `PersonalBusy`.
    - A link with an expired lease is fenced first (`expirePersonalLease`).
    - With reason `scope`, it also pushes the scope to a running worker. With reason `history`, it resumes pending history: allowed chats that have no history yet, or `done` when there are none.
  - **Idle stop**: 60 s after `drained`, restarted by `history_done`, `extend`, a ready waiter that resolves, or the end of a history request. Pending holds (history, waiters) stop the timer.
  - **`close(linkId, why)`**: stop without revoke, then fence. If the lease is still this window's, it writes the audit `{ messages, chats, keyBatches, seconds }`. If the worker had drained, it also sets `last_sync_at` as the owner.
  - **`pushScope(ref)`**: sends a `scope` frame to a running worker. If the worker has not answered its `start` yet, the scope goes out on its first frame. If no worker is running, it opens a window whose `start` carries the scope. At the cap it queues a `scope` sync job.
  - **`fetchHistory(ref, chatIds)`**:
    - Uses only the owner's allowed chats, opened from their seals in the caller's order, and sets `history_state = pending`.
    - Each request is `fetch_history` with `count: 50`, at most one per 2 s per link.
    - It continues a chat from the oldest `history` item of the last page until that item is older than `history_days`, a page comes back empty or times out, or 10 pages are done.
    - At the end it sets `done`, or `unavailable` when no chat could be fetched.
  - **`ready(ref, ms)`**: opens a window if needed and waits for a free slot (checked every second). It resolves on `drained` and keeps the window open for another idle period. It rejects after the timeout, on denial, or when the window ends.
- **`whatsapp.ts`**: org links are unchanged.
  - Every personal session attaches to a window on start. Accepted personal frames feed it (counts, drain, history pages).
  - Stops and closes detach the session, and a stop never runs `ended()`.
  - While a fetch runs, `history_done` no longer calls the ingest's `historyDone`.
  - The controller exposes `windows`.
- **`index.ts`**:
  - The module builds `Connections` as `Required<Connections>`, so all four new members are wired.
  - It registers the `messaging.personal.sync` worker with `localConcurrency: 4`.
  - Without a broker the members do nothing: `skipped`, `unavailable`, or `ready` rejects.
- **`link-lifecycle.ts`**: `Connections` gains `syncPersonal`, `pushScope`, `fetchHistory` and `ready`.

## TDD record

| Task | RED | GREEN |
|---|---|---|
| 1: windows, cap, idle stop, fencing, job | d82724d12: the suite failed to load (`./personal-window` missing) | 9408c9bd7: 5/5 |
| 2: scope, history, ready | 5e3f80e98: the first run failed 2 of 4 cases. One was a real defect: chats came back in database order, so pages of different chats interleaved (intermittent). The other was a test bug: the handshake caught the previous, stopped worker, fixed before the commit. | 24f1288f3: 9/9, twice in a row |

**Task 2 compliance note:** `pushScope`, `fetchHistory` and `ready` were written into the class together with Task 1 (9408c9bd7). So their scope-push and all-unavailable cases passed on their first run, and only the ordering defect was driven by a failing test.

## Verification

- `personal-window.int.test.ts`: 9/9, run 3 times. Each run uses an idle time of 500 ms and a pacing of 150 ms; the 60 s and 2 s production constants are asserted.
- Regressions, all passing:
  - The whatsapp, leases, personal-ingest, personal-pair-code, qr, recovery and key-store int tests, plus the `lib/jobs` unit tests: 8 files, 90 tests.
  - After the last change, whatsapp, leases, personal-ingest, personal-pair-code and personal-link: 5 files, 40 tests.
- `pnpm --filter @ocw/api typecheck`: clean. A first run failed only in other executors' in-flight files: `personal-retention.int.test.ts` and `recovery.int.test.ts` build `Connections`, which led to deviation 3, and `agent-channel/personal-whatsapp.int.test.ts` belongs to plan 12.
- Biome: no errors in the touched files. The three `useTemplate` infos in `testing-whatsapp.ts` are on lines from before this plan.
- Acceptance greps: `messaging.personal_window` (personal-window.ts:282), `PERSONAL_SYNC_JOB` (index.ts), and `pushScope` / `fetchHistory` / `ready` (link-lifecycle.ts) are all present.
- Not run: `pnpm verify`, per the shared execution rules.

## Deviations from Plan

1. **[Rule 3 - Blocking] Retry with backoff needed `lib/jobs.ts`.** The queue had pg-boss's default retries (2, with no delay), so a window over the cap would have been lost after a few seconds. I added `"messaging.personal.sync": { retryLimit: 6, retryDelay: 10, retryBackoff: true }`, which waits about 10 min in total. The file is not in this plan's list, and no parallel plan owns it.
   - Shared-tree side effect: the commit (9408c9bd7) also picked up plan 12's in-flight `"read"` reason line in the same file, because a pathspec commit takes the whole file. Plan 12 has since committed the matching `PersonalSyncReason`, so HEAD type-checks.
2. **The cap is counted in the process, not under a DB advisory lock.** RLS lets the app role count leases only within one tenant, and a cross-tenant count would need a new definer function in `post-migrate.sql`, which this plan does not own. The controller and its sessions already live in one API process (Pitfall 10, ADR-0070).
   - The slot is checked and reserved with no `await` in between, so concurrent jobs cannot both take the last one.
   - With a second API replica, which this phase does not support, each replica would cap separately.
3. **The new `Connections` members are optional on the interface.** Two test doubles outside this plan build `Connections` (`recovery.int.test.ts` and plan 11's `personal-retention.int.test.ts`). The module's object is `Required<Connections>`, so production always wires all four.
4. **Injectable timings instead of fake timers.** These tests use a real database, a real wire and the controller's renewal timers, and faking `setTimeout` would stall them. Instead, `createWhatsAppController` takes `windowOptions` (`idleMs`, `paceMs`, `historyWaitMs`, `drainMs`, `maxLive`), and the tests assert lower bounds on the real gaps.
5. **[Rule 2] Changes beyond the plan:**
   - The 5-minute drain deadline for windows a sync opens.
   - `expirePersonalLease`, the lease expiry from the 34-08 hand-off.
   - Resuming history on a `history` sync. Without it, plan 11's minute sweep would reopen a window every minute for a link stuck in `pending`.
6. **The idle rule is "drained, then quiet", with no hard dependency on `history_done`.** A reconnect may never send `history_done`, and a window that waited for it would never close. Each `history_done` restarts the idle period instead.

## Hand-offs

- **compose.yaml / docs (34-02 hand-off):** `OCW_MESSAGING_PERSONAL_MAX_LIVE` is still not passed to the API in `compose.yaml`, because that file is not in this plan's list. The API reads it from the environment with a default of 50, so the default already works. Whoever owns `compose.yaml` next should pass it through, along with the compose test.
- **34-11 (the personal tick):** a pairing whose lease expired (the API restarted mid-pairing) stays `pairing` with a writer, and `/link` and `/pair` answer `writer_busy`. Sync jobs reach only connected links. The tick should call `expirePersonalLease(d, tx, lockedLink)` on due personal links whose lease has expired. It fences the link, erases the credentials of an unverified pairing and audits `messaging.lease_expired`.
- **34-12:** use `connections.syncPersonal(ref, "read")`. A reason without its own branch just opens or extends a window.
- **34-15:**
  - `pushScope(ref)` and `fetchHistory(ref, addedChatRowIds)` take `{ organizationId, linkId }` and `messaging_personal_chats.id` values, not chat ids in clear.
  - `fetchHistory` sets `pending` itself and resolves only when every page is done, so call it after commit without awaiting it in the request.
  - Disconnect between windows has no worker to revoke on the phone, so it now answers `unconfirmed`. To revoke, `/disconnect` must `ready(ref, ...)` before it fences and stops, or accept `unconfirmed`. Its owner decides.
- **34-16:** `ready(ref, 60_000)` resolves on a drained worker and keeps the window open for one idle period. Call `windows.extend(linkId)` (exposed on the controller) if a send can take longer. `ready` waits for a free slot at the cap instead of failing at once.
- **Pre-existing behaviour, not changed:** if access is withdrawn during a window, the 20 s renewal check closes the wire, and the controller then marks the link `attention` / `lost` through `ended()`, not `paused`. Only a sync job that finds the denial pauses the link.
- **UI:** while a window runs, the link shows `syncing` (the lease acquire sets it) until the worker drains, then `connected`.

## Known Stubs

None.

## Threat Flags

| Flag | File | Description |
|------|------|-------------|
| threat_flag: user-less write | apps/api/src/modules/messaging/personal-window.ts | Window close and `expirePersonalLease` fence personal links and write their audit row user-less (tenant only); the audit carries counts and seconds only, and only lease and status columns change. |

## Self-Check: PASSED

- Files exist: personal-window.ts, personal-window.int.test.ts.
- Commits in `git log`: d82724d12 (test), 9408c9bd7 (feat), 5e3f80e98 (test), 24f1288f3 (fix).
