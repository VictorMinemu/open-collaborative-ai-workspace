---
phase: 34-personal-whatsapp-for-alter
fixed_at: 2026-12-28T21:10:00Z
review_path: .planning/phases/34-personal-whatsapp-for-alter/34-REVIEW.md
iteration: 1
findings_in_scope: 17
fixed: 12
skipped: 5
status: partial
---

# Phase 34: Code Review Fix Report

**Fixed at:** 2026-12-28
**Source review:** .planning/phases/34-personal-whatsapp-for-alter/34-REVIEW.md
**Iteration:** 1

**Summary:**
- Findings in scope: 16 (4 Critical, 6 Warning, 6 Info; Info only where cheap and safe)
- Fixed: 11 (all Critical, all Warning, IN-01)
- Skipped: 5 (IN-02 to IN-06)

**Where verification ran:** in the main checkout (`t3/proactive-agent-onboarding`), not in an isolated worktree. The
coordinator asked for pathspec commits on the shared tree, and a fresh worktree has no `node_modules`. Each fix was
written test first. The focused suites and `tsc --noEmit` for `apps/api` and `packages/db` ran after each fix. This is
not a `pnpm verify` run: 34-21 owns the full verify on this tree.

Final focused pass, after the last commit (every file run on its own, `--hookTimeout 180000` because the machine was at
load 14 to 17 while 34-21 ran):

| Suite | Result |
| --- | --- |
| `apps/api/src/upgrade.int.test.ts` (HEAD_ONLY and migration list include 20270102094000) | 56 passed |
| `messaging/personal-window.int.test.ts` | 12 passed |
| `messaging/personal-pair-code.int.test.ts` | 18 passed |
| `messaging/personal-retention.int.test.ts` | 6 passed |
| `messaging/personal-send.int.test.ts` | 14 passed |
| `messaging/personal-ingest.int.test.ts` | 17 passed |
| `messaging/personal-read`, `personal-link`, `personal-scope`, `personal-isolation`, `key-store` | 25 passed |
| `automation/personal-follow-up`, `agent-channel/personal-whatsapp`, `bot-capabilities/whatsapp-turn`, `agent/onboarding-whatsapp` | 34 passed |
| `packages/db/src/personal-whatsapp-schema.int.test.ts` | 12 passed |
| `packages/db/src/personal-whatsapp-bots-backfill.int.test.ts` | passed with `--testTimeout 120000` (it hit the 5 s default under load and takes about 9 s; the code it tests did not change) |

Database changes:
- Migration `20270102094000_personal_whatsapp_sync_attempts` adds `messaging_personal.sync_attempt_at`, `sync_failures`
  and a check. It is in HEAD_ONLY and in the migration-list assertion.
- Every SQL change sits in the guarded Phase 34 block. Its guard now also requires `sync_failures`. No section before
  the split markers changed.

## Fixed Issues

### CR-01: A transient worker failure leaves a personal link in `attention` with no recovery except a purging disconnect

**Files modified:** `apps/api/src/modules/messaging/personal-window.ts`, `personal-retention.ts`, `personal-routes.ts`,
`packages/db/sql/post-migrate.sql`, tests in `personal-window.int.test.ts`, `personal-pair-code.int.test.ts`,
`personal-retention.int.test.ts`
**Commit:** c541f6b23
**Applied fix:**
- A verified link in `attention` for `lost` or `unavailable` keeps its credentials and is now resumable
  (`resumable()`, `syncableLink()`). `#open` and the tick accept it.
- `messaging_personal_due` retries it without a due follow-up, with the CR-03 backoff, until a window drains it back to
  `connected`.
- "Vincular de nuevo" from `attention` works without Disconnect. It clears the old device's credentials (the same
  fields `pair/cancel` clears) and keeps the chats. Only the same number can bind; another number ends as
  `different_account`.
- A cancelled link-again goes back to `attention` and does not become `disconnected` with chats left behind.

**Status:** fixed: requires human verification (state-machine logic)

### CR-02: Paused personal links never resume

**Files modified:** `apps/api/src/modules/messaging/personal-settings.ts`, `packages/db/sql/post-migrate.sql`, tests
**Commit:** 78a072f9b
**Applied fix:**
- The sweep syncs `paused` links like `connected` ones. The window re-checks access and drains them back to
  `connected`.
- When the org switch goes from off to on, `resumeAll` moves each paused link to `connected` if its owner is still an
  active member with `messaging.personal`. This is a status change only and starts no worker.
- `FOLLOW_UP_READABLE` is unchanged on purpose. A follow-up skips as `source_unavailable` (the visible reason) while the
  link is paused, and runs again once it is connected.

**Status:** fixed: requires human verification (state-machine logic)

### CR-03: The follow-up sweep can starve the whole installation behind links that are always denied

**Files modified:** `packages/db/sql/post-migrate.sql`, `packages/db/src/schema/app.ts`, new migration
`packages/db/drizzle/20270102094000_personal_whatsapp_sync_attempts/`, `apps/api/src/modules/messaging/personal-window.ts`,
`personal-ingest.ts`, `apps/api/src/upgrade.int.test.ts`, `personal-retention.int.test.ts`
**Commit:** 4fcce15ae
**Applied fix:**
- `messaging_personal_due` skips organizations with the switch off and deactivated owners.
- Every pick is stamped: `sync_attempt_at`, plus one more `sync_failures`. A drained window or a finished history
  resets the count.
- Links are ordered by their last pick. The wait before the next pick grows 2, 4, 8, 16 and 32 minutes, then caps at
  60, and applies to pending history too.
- `FOR UPDATE SKIP LOCKED` keeps two concurrent sweeps from picking the same link.
- Test: 105 stuck links plus one healthy link. The healthy link gets its sync on the second tick, the switch-off and
  departed links are never picked, and a third tick picks nothing.

**Status:** fixed: requires human verification (scheduling logic)

### CR-04: Phone numbers reach the database in plain text as chat and sender names

**Files modified:** `apps/api/src/modules/messaging/personal-ingest.ts`, `packages/db/sql/post-migrate.sql`, tests in
`personal-ingest.int.test.ts` and `personal-whatsapp-schema.int.test.ts`
**Commit:** e067bd175
**Applied fix:**
- `storedName()` applies the tool contract's `isWhatsAppAddressLike` (NFKC, format characters dropped, Unicode digits
  normalized; matches JIDs and runs of 7 or more digits). A chat or sender name that matches is stored as NULL. A known
  chat renamed to a number keeps its old name.
- The guarded block also NULLs existing `messaging_personal_chats.name` and `messaging_personal_messages.sender_name`
  values that look like addresses or numbers. It uses NFKC and drops common format characters.
- The tests scan stored rows for 7-digit runs and JIDs.

### WR-01: Drafts stuck in `attempting` keep their text forever, and a draft stuck in `queued` polls forever

**Files modified:** `apps/api/src/modules/messaging/personal-send.ts`, `personal-retention.ts`,
`packages/db/sql/post-migrate.sql`, tests in `personal-send.int.test.ts` and `personal-whatsapp-schema.int.test.ts`
**Commits:** 58517fb4d, f1ca3d2ca (the follow-up the coordinator asked for after the security review)
**Applied fix:**
- One 10-minute cutoff for drafts left `queued`, compared on the database clock everywhere:
  - The view reads such a draft as `refused`, so the card stops polling.
  - `runPersonalSend` refuses it in its first transaction. The age condition sits in the UPDATE's WHERE with `now()`.
    The draft becomes `refused`, its text is erased, and one `messaging.personal_sent` audit is written with reason
    `stale`. Nothing is sent. The move to `attempting` also requires the draft to be younger than the cutoff.
- Settlement of stuck drafts:
  - `app.personal_stale_draft_orgs` lists organization ids only.
  - `app.settle_stale_personal_drafts` runs user-less and in the caller's tenant only. It moves drafts `attempting` for
    more than 5 minutes to `unknown` and drafts `queued` for more than 10 minutes to `refused`, erases their text, and
    returns organization, draft, owner, agent, attempt id and outcome.
  - The tick writes one ids-only `messaging.personal_sent` audit (reason `stale`, system actor) per returned row, in
    the same transaction. Nothing is ever resent.
- Tests: a late job sees a stale draft and sends 0, each settled draft gets exactly one audit with no text, a second
  settle finds nothing, and a member's own session is refused.
- Change from the reviewer's suggestion: a stale queued draft reads as `refused`, not `expired`. That way the view, the
  job and the purge show the same final state.

**Status:** fixed: requires human verification (state logic)

### WR-02: The recipient check is weaker than the text check

**Files modified:** `apps/api/src/modules/messaging/personal-read.ts`, `personal-send.ts`, `personal-send.int.test.ts`
**Commit:** ecf3ab817
**Applied fix:** `showableName()` is now the one rule for the read model's `shownName` and the send card's
`recipientLabel`. A name is refused when it has a Cc or Cf character, fails `hasHiddenCharacters`, or has no letter,
digit or symbol. Names that are only U+3164, only U+2800, `Ana` plus U+2060, or `...` are now blocked as
`recipient_unknown`.

### WR-03: QR pairing bypasses `OCW_MESSAGING_PERSONAL_MAX_LIVE` and has no per-member rate limit

**Files modified:** `apps/api/src/modules/messaging/personal-window.ts`, `link-lifecycle.ts`, `index.ts`,
`personal-pair-limits.ts`, `personal-routes.ts`, tests in `personal-window.int.test.ts` and
`personal-pair-code.int.test.ts`
**Commit:** 0a9c514c3
**Applied fix:**
- `PersonalWindows.reservePairing()` checks the cap and reserves a slot with no await in between. The reservation
  counts in `live()` until the pairing's worker has started. At the cap the route answers 503 `busy`.
- `POST /me/whatsapp/pair` has its own per-member route limit, `PAIR_QR_LIMITS`: 10 per 10 minutes, counted whatever
  the answer.

### WR-04: "Send after my approval" survives a complete disconnect

**Files modified:** `packages/db/sql/post-migrate.sql`, `apps/api/src/modules/messaging/personal-routes.ts`,
`personal-pair-code.int.test.ts`
**Commit:** c079b99ce
**Applied fix:**
- `purge_personal_whatsapp_of` resets `allow_send = false` and the sweep columns. It runs on disconnect and on
  deactivation.
- The re-link branch of `POST /link` applies the requested `historyDays` and `retentionDays` to both rows, like a new
  link, and keeps sending off.

### WR-05: `app.prune_messaging_key_receipts` can delete an organization link's receipts

**Files modified:** `packages/db/sql/post-migrate.sql`, `personal-whatsapp-schema.int.test.ts`
**Commit:** 5325e351d
**Applied fix:** The function finds the link only when `mode = 'personal'`. A test shows an org link's receipts stay
untouched.

### WR-06: A sync that meets a window while it closes reports `extended`

**Files modified:** `apps/api/src/modules/messaging/personal-window.ts`, `personal-window.int.test.ts`
**Commit:** 105e7433c
**Applied fix:**
- `#open` throws `PersonalBusy` for a window that is closing and no longer reports it as `extended`. The sync job then
  retries, `ready()` waits, and a scope push is queued again; the next attempt opens a new window.
- The test drives `PersonalWindows` with a worker that stops slowly, so the closing window is really there.
- With today's controller the gap is very small, because `stop` detaches synchronously. The fix is defensive.

**Status:** fixed: requires human verification (concurrency logic)

### IN-01: Ingest trusts the worker's history window

**Files modified:** `apps/api/src/modules/messaging/personal-ingest.ts`, `personal-ingest.int.test.ts`
**Commit:** d8077fbad
**Applied fix:** A history item older than `history_days` is dropped at ingest. Live items are unaffected.

### Verifier follow-up: a link stopped for a backlog (`attention` / `sync`) was never retried

**Files modified:** `apps/api/src/modules/messaging/personal-window.ts`, `packages/db/sql/post-migrate.sql` (guarded
Phase 34 block), `personal-window.int.test.ts`
**Commit:** c5edfa604
**Applied fix:** `sync` is now a transient reason, in `TRANSIENT` and in `messaging_personal_due`. It gets the same
2 to 60 minute backoff as `lost` and `unavailable` until a window drains it back to `connected`. A link in attention for
another reason (tested with `replaced`) is still never retried. The window and retention suites, the schema suite and
`upgrade.int.test.ts` pass.

**Status:** fixed: requires human verification (state-machine logic)

## Skipped Issues

### IN-02: `moveOwnerWhatsAppCards` limits to 50 before it filters by owner

**File:** `apps/api/src/modules/agent-channel/whatsapp-card.ts:240-259`
**Reason:** Not cheap to do test first. A reproducing test needs a fixture with more than 50 open `whatsapp` cards, and
the header format would have to be filtered in SQL. Left for a planned fix.
**Original issue:** An owner with more than 50 open cards can leave some cards in `syncing`.

### IN-03: After a recipient-only change, the send card stays expanded and Send stays enabled

**File:** `apps/web/components/chat/whatsapp-send-view.tsx:91, 417-421`
**Reason:** This is a web interaction rule (the "read again" behaviour, W2), and the server binding to the action hash
already holds. It needs a UI review and screenshot, which is outside this API pass.
**Original issue:** The card does not reset on an `actionHash` change.

### IN-04: `replyTo` is checked and then discarded

**File:** `apps/api/src/modules/agent-channel/personal-whatsapp.ts:439`; `apps/api/src/modules/messaging/personal-send.ts:483-496`
**Reason:** A contract decision: either drop `replyTo` from the tool contract and the plugin mirror, or store it and
bind it into the approval hash. Neither is a cheap, safe local change.
**Original issue:** The model is told it can quote, but the sent message is unquoted.

### IN-05: A follow-up whose link is gone keeps firing skipped runs indefinitely

**File:** `apps/api/src/modules/automation/runner.ts:465-485`
**Reason:** Needs a product decision: how many skips before pausing, and the notice copy. CR-01 and CR-02 already end
the "forever" case for links in attention and paused links. Only a disconnected link still skips.
**Original issue:** Up to 288 `source_unavailable` rows a day per automation, and the member is never told.

### IN-06: The WhatsApp card decline route skips the origin check

**File:** `apps/api/src/modules/agent-channel/whatsapp-card.ts:317-377`
**Reason:** The route matches every other card decision route, which rely on the cookie policy. Adding the check here
alone would import a messaging-internal helper into agent-channel and make card routes inconsistent. If it is wanted, it
belongs in one change for all card routes.
**Original issue:** `/me/whatsapp/*` POSTs call `trustedOrigin`; `POST /cards/:messageId/whatsapp` does not.

---

_Fixed: 2026-12-28_
_Fixer: Claude (gsd-code-fixer)_
_Iteration: 1_
