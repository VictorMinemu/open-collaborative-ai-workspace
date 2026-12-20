---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
reviewed: 2026-12-17T21:17:20Z
depth: standard
files_reviewed: 200
files_reviewed_list:
  - .github/workflows/release.yml
  - apps/api/src/app.ts
  - apps/api/src/authz.int.test.ts
  - apps/api/src/modules/ai-chat/index.ts
  - apps/api/src/modules/ai-chat/service.ts
  - apps/api/src/modules/ai-chat/turn.ts
  - apps/api/src/modules/ai-chat/work-cards.int.test.ts
  - apps/api/src/modules/ai-chat/work-origin.int.test.ts
  - apps/api/src/modules/ai-chat/work-origin.ts
  - apps/api/src/modules/artifact/artifact-bytes.ts
  - apps/api/src/modules/artifact/artifact-completion.ts
  - apps/api/src/modules/artifact/artifact-keys.int.test.ts
  - apps/api/src/modules/artifact/artifact-keys.ts
  - apps/api/src/modules/artifact/artifact-lifetime.int.test.ts
  - apps/api/src/modules/artifact/artifact-lifetime.ts
  - apps/api/src/modules/artifact/artifact-preview.ts
  - apps/api/src/modules/artifact/artifact-staging.int.test.ts
  - apps/api/src/modules/artifact/artifact-staging.ts
  - apps/api/src/modules/artifact/artifact-sweeper.int.test.ts
  - apps/api/src/modules/artifact/artifact-sweeper.ts
  - apps/api/src/modules/artifact/completion-recovery.int.test.ts
  - apps/api/src/modules/artifact/host-upload.int.test.ts
  - apps/api/src/modules/artifact/index.ts
  - apps/api/src/modules/artifact/reservation.int.test.ts
  - apps/api/src/modules/artifact/reservation.ts
  - apps/api/src/modules/artifact/session-artifacts.int.test.ts
  - apps/api/src/modules/artifact/session-storage.int.test.ts
  - apps/api/src/modules/artifact/session-storage.ts
  - apps/api/src/modules/artifact/storage.test.ts
  - apps/api/src/modules/artifact/storage.ts
  - apps/api/src/modules/chat/index.ts
  - apps/api/src/modules/chat/message-actions.ts
  - apps/api/src/modules/chat/service.ts
  - apps/api/src/modules/chat/work-card-history.int.test.ts
  - apps/api/src/modules/chat/work-cards.int.test.ts
  - apps/api/src/modules/chat/work-cards.ts
  - apps/api/src/modules/chat/work-origin.int.test.ts
  - apps/api/src/modules/chat/work-origin.ts
  - apps/api/src/modules/device/hub.ts
  - apps/api/src/modules/device/session-files.ts
  - apps/api/src/modules/organization/index.ts
  - apps/api/src/modules/organization/permissions/policy.ts
  - apps/api/src/modules/organization/permissions/resolve.ts
  - apps/api/src/modules/secrets/index.ts
  - apps/api/src/modules/work-session/admission.ts
  - apps/api/src/modules/work-session/artifact-access.int.test.ts
  - apps/api/src/modules/work-session/artifact-access.ts
  - apps/api/src/modules/work-session/artifact-command.int.test.ts
  - apps/api/src/modules/work-session/artifact-command.ts
  - apps/api/src/modules/work-session/artifact-commit.int.test.ts
  - apps/api/src/modules/work-session/artifact-commit.ts
  - apps/api/src/modules/work-session/artifact-links.int.test.ts
  - apps/api/src/modules/work-session/artifact-links.ts
  - apps/api/src/modules/work-session/artifact-preview.int.test.ts
  - apps/api/src/modules/work-session/artifact-recovery.int.test.ts
  - apps/api/src/modules/work-session/artifact-redemption.int.test.ts
  - apps/api/src/modules/work-session/artifact-redemption.ts
  - apps/api/src/modules/work-session/artifact-result.int.test.ts
  - apps/api/src/modules/work-session/artifact-result.ts
  - apps/api/src/modules/work-session/artifact-routes.int.test.ts
  - apps/api/src/modules/work-session/artifact-routes.ts
  - apps/api/src/modules/work-session/artifact-runtime.int.test.ts
  - apps/api/src/modules/work-session/artifact-runtime.ts
  - apps/api/src/modules/work-session/artifact-selection.int.test.ts
  - apps/api/src/modules/work-session/artifact-selection.ts
  - apps/api/src/modules/work-session/assign.ts
  - apps/api/src/modules/work-session/chat-admission.int.test.ts
  - apps/api/src/modules/work-session/chat-handoff.int.test.ts
  - apps/api/src/modules/work-session/chat-launch.int.test.ts
  - apps/api/src/modules/work-session/chat-launch.ts
  - apps/api/src/modules/work-session/facts.ts
  - apps/api/src/modules/work-session/file-authority.ts
  - apps/api/src/modules/work-session/folder-privacy.int.test.ts
  - apps/api/src/modules/work-session/follow-notices.ts
  - apps/api/src/modules/work-session/follow.ts
  - apps/api/src/modules/work-session/handoff-races.int.test.ts
  - apps/api/src/modules/work-session/index.ts
  - apps/api/src/modules/work-session/launch-audience.int.test.ts
  - apps/api/src/modules/work-session/launch-audience.ts
  - apps/api/src/modules/work-session/launch-card-actions.int.test.ts
  - apps/api/src/modules/work-session/launch-card.int.test.ts
  - apps/api/src/modules/work-session/launch-card.ts
  - apps/api/src/modules/work-session/launch-context.ts
  - apps/api/src/modules/work-session/launch-review.int.test.ts
  - apps/api/src/modules/work-session/launch-review.ts
  - apps/api/src/modules/work-session/participants.ts
  - apps/api/src/modules/work-session/policy.int.test.ts
  - apps/api/src/modules/work-session/policy.ts
  - apps/api/src/modules/work-session/queue-order.ts
  - apps/api/src/modules/work-session/routes.ts
  - apps/api/src/modules/work-session/service.ts
  - apps/api/src/modules/work-session/start.ts
  - apps/api/src/modules/work-session/visibility.ts
  - apps/api/src/testing-artifact-storage.ts
  - apps/api/src/testing-artifacts.ts
  - apps/api/src/testing-device.ts
  - apps/api/src/testing-work-launch.ts
  - apps/api/src/upgrade.int.test.ts
  - apps/desktop/e2e/artifact-workspace.e2e.ts
  - apps/desktop/e2e/playwright.config.ts
  - apps/desktop/src/main/workspace-transfer.ts
  - apps/desktop/src/main/workspace-transport.test.ts
  - apps/desktop/src/main/workspace-transport.ts
  - apps/local-runtime/src/artifact-upload.test.ts
  - apps/local-runtime/src/artifact-upload.ts
  - apps/local-runtime/src/daemon.test.ts
  - apps/local-runtime/src/daemon.ts
  - apps/local-runtime/src/device-link.test.ts
  - apps/local-runtime/src/session-artifact.test.ts
  - apps/local-runtime/src/session-artifact.ts
  - apps/local-runtime/src/session-files.ts
  - apps/local-runtime/src/session-inventory.ts
  - apps/web/components/ai-chat/ai-chat-header.tsx
  - apps/web/components/ai-chat/ai-message.tsx
  - apps/web/components/chat/agent-card.tsx
  - apps/web/components/chat/channel-view.tsx
  - apps/web/components/chat/message-list.tsx
  - apps/web/components/chat/thread-panel.tsx
  - apps/web/components/chat/work-session-card.test.tsx
  - apps/web/components/chat/work-session-card.tsx
  - apps/web/components/settings/work-zone-policy-settings.test.tsx
  - apps/web/components/settings/work-zone-policy-settings.tsx
  - apps/web/components/work-zone/artifact-list.test.tsx
  - apps/web/components/work-zone/artifact-list.tsx
  - apps/web/components/work-zone/artifact-share.test.tsx
  - apps/web/components/work-zone/artifact-share.tsx
  - apps/web/components/work-zone/chat-launch.test.tsx
  - apps/web/components/work-zone/chat-launch.tsx
  - apps/web/components/work-zone/files-panel.test.tsx
  - apps/web/components/work-zone/files-panel.tsx
  - apps/web/components/work-zone/new-session-dialog.tsx
  - apps/web/components/work-zone/session-panels.tsx
  - apps/web/desktop/client.test.tsx
  - apps/web/desktop/client.tsx
  - apps/web/desktop/operations.tsx
  - apps/web/desktop/resources.test.tsx
  - apps/web/lib/card-queries.ts
  - apps/web/lib/realtime.tsx
  - apps/web/lib/session-artifacts.test.ts
  - apps/web/lib/session-artifacts.ts
  - apps/web/lib/work-admission.test.ts
  - apps/web/lib/work-admission.ts
  - apps/web/lib/work-card-loss.test.ts
  - apps/web/lib/work-launch.test.ts
  - apps/web/lib/work-launch.ts
  - apps/web/lib/workzone-policy-queries.ts
  - e2e/compose/scenario-a.spec.ts
  - e2e/compose/scenario-b.spec.ts
  - e2e/playwright.compose.config.ts
  - e2e/playwright.config.ts
  - e2e/support/artifact-actors.ts
  - e2e/support/artifact-browser.test.ts
  - e2e/support/artifact-browser.ts
  - e2e/support/artifact-desktop.test.ts
  - e2e/support/artifact-desktop.ts
  - e2e/support/artifact-proof.test.ts
  - e2e/support/artifact-proof.ts
  - e2e/support/artifact-receipts.ts
  - e2e/support/launch-browser.test.ts
  - e2e/support/launch-browser.ts
  - e2e/support/scenario-a.test.ts
  - e2e/support/scenario-a.ts
  - e2e/support/scenario-b.test.ts
  - e2e/support/scenario-b.ts
  - e2e/tests/chat-work-zone.spec.ts
  - e2e/tests/work-zone-artifacts.spec.ts
  - e2e/tests/work-zone-policy.spec.ts
  - packages/contracts/src/agent-cards.test.ts
  - packages/contracts/src/agent-cards.ts
  - packages/contracts/src/chat.ts
  - packages/contracts/src/desktop-operations.test.ts
  - packages/contracts/src/desktop-operations.ts
  - packages/contracts/src/device-link.ts
  - packages/contracts/src/index.ts
  - packages/contracts/src/session-artifacts.test.ts
  - packages/contracts/src/session-artifacts.ts
  - packages/contracts/src/work-launch.test.ts
  - packages/contracts/src/work-launch.ts
  - packages/contracts/src/work-session.ts
  - packages/contracts/src/work-zone-policy.ts
  - packages/db/drizzle/20261216120000_artifact_policy/migration.sql
  - packages/db/drizzle/20261216121000_session_artifacts/migration.sql
  - packages/db/drizzle/20261216122000_work_launch/migration.sql
  - packages/db/sql/post-migrate.sql
  - packages/db/src/artifact-isolation.int.test.ts
  - packages/db/src/launch-isolation.int.test.ts
  - packages/db/src/rls-isolation.int.test.ts
  - packages/db/src/schema/app.ts
  - packages/protocol/src/index.test.ts
  - packages/protocol/src/index.ts
  - scripts/e2e-isolated.sh
  - scripts/gate/artifact-acceptance.mjs
  - scripts/gate/artifact-acceptance.test.mjs
  - scripts/gate/artifact-observations.mjs
  - scripts/gate/artifact-tls.mjs
  - scripts/gate/backup-roundtrip.mjs
  - scripts/gate/backup-roundtrip.test.mjs
  - scripts/gate/compose-gate.mjs
  - scripts/gate/compose-gate.test.mjs
  - scripts/gate/lib.mjs
findings:
  critical: 8
  warning: 3
  info: 0
  total: 11
status: issues_found
---

# Phase 12: Code Review Report

**Reviewed:** 2026-12-17T21:17:20Z
**Depth:** standard
**Files Reviewed:** 200
**Status:** issues_found

## Summary

The review found eight functional blockers and three warnings in publication, recovery, live conversation updates and desktop downloads. The highest-impact cases let a file outlive the retention period the publisher confirmed or leave a committed session or transfer without a recoverable status.

This was a static review of the integrated Phase 12 scope and its relevant callers. The reproduction steps below describe paths through the code. No tests, builds, live requests, release jobs or device observations were run during this review.

The recorded rehearsal in `12-35-SUMMARY.md:68-72` uses a development desktop, synthetic providers and browser viewports. Scenario A checks web approval and two matching downloads (`e2e/support/scenario-a.ts:140-142,341-365`). Scenario B checks an owner download and a denied second viewer under the AI handoff rules (`scripts/gate/artifact-acceptance.mjs:90-102`). Signed installations, physical controllers, live providers, assistive technology and operator observation remain open under ART-06. The signed observer registry is still empty at `scripts/gate/artifact-acceptance.mjs:551-558`. The rehearsal cannot establish release acceptance.

## Narrative Findings (AI reviewer)

## Critical Issues

### CR-01: [BLOCKER] Publication can use a longer retention period than the publisher confirmed

**File:** `apps/web/lib/session-artifacts.ts:466-488`, `packages/contracts/src/session-artifacts.ts:13-21`, `apps/api/src/modules/work-session/artifact-routes.ts:333-354`

**Issue:** The confirmation shows the policy and maximum days at `apps/web/components/work-zone/artifact-share.tsx:54-58`. The browser checks that policy one final time, but the POST carries only the operation, selection and recipients. If the policy changes from 7 to 90 days after the GET and before the POST reaches the API, the API starts with the new revision. Its second check compares against that same revision. Even the reservation check at `apps/api/src/modules/artifact/reservation.ts:73-91` can succeed, allowing the copy to outlive the displayed seven days.

**Fix:** Include the reviewed policy revision in the typed publish request and verify it at the first policy read and under the reservation lock. Return a policy conflict and reopen review on mismatch. Hold the POST after the final GET, increase retention, then release the POST and assert that the stale confirmation creates neither a transfer nor a device command.

### CR-02: [BLOCKER] A device owner cannot recover a committed chat launch after a lost response and reload

**File:** `apps/web/components/work-zone/new-session-dialog.tsx:483-489,877-879,901-917,965-973`, `apps/web/lib/work-admission.ts:61-87,129-137`, `apps/api/src/modules/work-session/start.ts:784-786,805-824,925-932`, `apps/api/src/modules/work-session/admission.ts:170-203`

**Issue:** A confirmed chat launch stores only the operation ID in the tab. A launch on the requester's own device creates no admission row. The only recovery lookup queries admissions and returns 404 for that successful operation. Reloading loses the in-memory callback that could replay the exact confirmation. The recovered panel then reports a missing request and dismissing it forgets the operation (`apps/web/components/work-zone/new-session/admission.tsx:163-168,203-208`). Starting again generates a fresh operation, so the existing launch can be mistaken for a failed start. The owner test at `apps/api/src/modules/work-session/chat-launch.int.test.ts:630-655` replays the complete POST. The browser loss case at `e2e/support/launch-browser.ts:963-1019` exercises a granted remote start.

**Fix:** Add a requester-scoped status read for a consumed chat launch by operation ID, checking the current session before returning its ID. Use it when no remote admission exists, including through desktop transport. Drop the committed response for a launch on the user's own device, reload before retry and verify recovery of the same session, first prompt and origin card with no second create.

### CR-03: [BLOCKER] An unrelated share change can erase a pending file transfer from the UI

**File:** `apps/web/lib/session-artifacts.ts:79-109,380-385,398-405,444-449,488-494,687-695`, `apps/web/components/work-zone/files-panel.tsx:114-121`

**Issue:** The transfer ID lives only inside the polling call. An access change for any file in the session reloads the list, aborts that same controller and clears the busy state. The aborted poll suppresses its result because its generation is no longer current. Granting access to file B while A is still transferring triggers this path through `apps/api/src/modules/work-session/artifact-access.ts:341-348`. A is absent from the published list, its selection is already cleared, and a subsequent failure has no visible status. The reload test waits for publication before reloading (`e2e/tests/work-zone-artifacts.spec.ts:196-205`).

**Fix:** Keep a minimal outstanding transfer receipt scoped to the viewer and session independently of the list generation. Discard old file data immediately, then resume status reads after rights are refreshed. Clear the receipt on terminal status or loss of the viewer's authority. Hold A pending, change B's share, then fail A and verify the failure appears with exactly one publish POST. Repeat with a successful completion.

### CR-04: [BLOCKER] Granting access after a result was posted leaves an open conversation on the placeholder

**File:** `apps/api/src/modules/work-session/artifact-access.ts:334-349`, `apps/web/lib/card-queries.ts:725-741,754-767,923-932`, `apps/web/components/chat/work-session-card.tsx:360-369`

**Issue:** A channel reader without the file share receives a neutral system message with no result binding (`apps/api/src/modules/work-session/artifact-result.ts:74-79`). Granting the share emits only a session event. The neutral message mounts no result component to subscribe to that session. Even if another component receives the event, the reducer needs an existing binding or a conversation update for the exact neutral message. With no other card for this session in the channel, the cached page stays unchanged until some unrelated refresh. The channel query remains fresh indefinitely at `apps/web/lib/chat-queries.ts:317-326`.

**Fix:** For an affected live result, emit the existing neutral conversation message-update marker on share changes. Resolve the viewer's current projection from history on receipt. Keep an eligible recipient in a channel with only the neutral result, grant access, revoke it and grant it again. The card should appear, disappear and reappear without a reload.

### CR-05: [BLOCKER] A Work Zone card update discards earlier pages of chat history

**File:** `apps/web/lib/card-queries.ts:699-704,744-800`, `apps/web/lib/replay-refresh.ts:43-54`, `apps/web/lib/chat-queries.ts:317-346,352-394`

**Issue:** Loading earlier or later messages merges them into a single cached window. A new card or a marker for a cached card schedules a full refetch of that window. The query fetches only the newest 50 messages or the initial page around the permalink. Its response replaces the expanded window. A reader viewing an older page can lose the visible rows and position while a session changes state elsewhere in the channel. This affects both desktop and phone layouts.

**Fix:** Refresh the affected message projection in the current window, preserving unrelated rows and pagination cursors. Keep the synchronous removal of stale projections. Exercise a channel with more than 100 messages, load older history, trigger a card update and check the visible anchor and both cursors. Repeat from a permalink after loading adjacent pages.

### CR-06: [BLOCKER] Reviewing a second file silently disables the first file's confirmation

**File:** `apps/web/components/work-zone/artifact-list.tsx:171-174,192-215,264-278`, `apps/web/lib/session-artifacts.ts:355-358,591-626`

**Issue:** Each file row keeps its own confirmation panel. The store has one selection ticket for the entire list. Open a result review for A, open one for B, cancel B and confirm A. A's button still looks active, but its ticket no longer matches. The handler returns silently and the panel closes without posting or explaining what happened. The test at `apps/web/components/work-zone/artifact-list.test.tsx:233-244` deliberately rejects the earlier ticket at the store level without exercising the two visible panels.

**Fix:** Let the list own one active confirmation and dismiss the previous panel when the selection changes. Alternatively, notify a row when its ticket expires and require a new review. Test the two-row sequence with keyboard and touch input. Each enabled confirmation must produce its own checked request or an explicit reason to review again.

### CR-07: [BLOCKER] A completed result still offers another post that can never succeed

**File:** `apps/web/components/work-zone/artifact-list.tsx:112,219-247`, `apps/web/lib/session-artifacts.ts:608-612,659-673`, `apps/api/src/modules/work-session/artifact-access.ts:242-280`, `packages/db/drizzle/20261216122000_work_launch/migration.sql:123-124`

**Issue:** The database permits one result per artifact revision. The list only exposes whether the publisher can manage shares, so both posting controls remain available where applicable after success. Success also discards the operation ID. Choosing another channel or returning that revision to the original AI chat creates a new operation. The unique constraint rejects it, and `apps/api/src/modules/chat/work-cards.ts:207-213` translates the conflict to a 404. The UI tells the publisher that file access changed even when all permissions are intact.

**Fix:** Return a separate per-revision posting state for the publisher, independent of share management. Replace the completed action with a posted indication, handle a concurrent completion by refreshing that state and keep exact-operation replay for uncertain responses. Post once, reload on another client and verify that managing recipients still works while a second destination cannot be confirmed.

### CR-08: [BLOCKER] Saving a one-byte file on desktop records two completed downloads

**File:** `apps/desktop/src/main/workspace-transfer.ts:329,521-537,767-775,793-801`, `apps/api/src/modules/work-session/artifact-redemption.ts:60-69,167-171,205-207`

**Issue:** The desktop downloads the original, writes the temporary copy and rechecks the link with a one-byte range before committing the save. For a one-byte file that range is the entire original. The API classifies both requests as successful full downloads because it compares the returned length to the original size. It emits two `file.downloaded` events for one save. The zero-length case also uses a second full GET for its final check. Both sizes are permitted at `packages/contracts/src/session-artifacts.ts:247`.

**Fix:** Retain the final authority check using a dedicated validation operation that cannot emit a completed-download event. Exercise empty, one-byte and larger files through the native save path and assert one completed download per successful action. Keep the test where access changes during the save.

## Warnings

### WR-01: [WARNING] The runtime picker and chat review disagree about a workspace account

**File:** `apps/web/components/work-zone/new-session-dialog.tsx:128-141,615-628,734-743`, `apps/web/components/work-zone/chat-launch.tsx:27-53`, `apps/api/src/modules/work-session/launch-audience.ts:72-83`

**Issue:** The chooser marks an installed runtime ready when an available workspace pool supplies the account, even if the device has no local login. Chat review then checks only the local login flag and asks for a signed-in runtime. The server repeats that check. The ordinary start path can select a workspace account at `apps/api/src/modules/work-session/start.ts:831-842,851-869`. A user can therefore select a ready runtime and be blocked without any explanation of the difference.

**Fix:** Use the same non-consuming account availability decision in the picker and review, with final selection at activation. If handoffs intentionally require a local login, show the restriction in the chooser before selection. Cover a pool-backed runtime without a device login and the same runtime after the pool becomes unavailable.

### WR-02: [WARNING] Cancelling the native Save dialog looks like an access failure

**File:** `apps/desktop/src/main/workspace-transfer.ts:757-759`, `apps/web/lib/workspace-transfer.ts:126-132`, `apps/web/lib/session-artifacts.ts:579-587`, `apps/web/components/chat/work-session-card.tsx:408-412,432-439`

**Issue:** Cancelling the picker returns 409 and the transport raises a download-cancelled exception. The caller's signal remains live. Session files discards the list and shows a failure, while the result card marks itself unavailable and requires Retry. The user simply dismissed a native dialog.

**Fix:** Propagate an explicit user-cancelled outcome and clear the busy state without resetting the current authorized result or file list. Keep invalidation and genuine access loss distinct. Cancel Save from each surface and verify that another download can begin immediately with no error alert.

### WR-03: [WARNING] Text previews display HTML entities instead of document punctuation

**File:** `apps/api/src/modules/artifact/artifact-preview.ts:6-12,36-45`, `apps/web/lib/session-artifacts.ts:238-242,289`, `apps/web/desktop/artifact-transfer.ts:80`, `apps/web/components/work-zone/artifact-list.tsx:104-109`, `apps/web/components/chat/work-session-card.tsx:457-461`

**Issue:** The API escapes five characters in its bounded excerpt. The browser and desktop only decode UTF-8. Both React surfaces then insert that string as a text node, so the source phrase `Report & review` displays as `Report &amp; review`. The server test at `apps/api/src/modules/work-session/artifact-preview.int.test.ts:40-54` checks the transport representation, leaving the rendered text untested.

**Fix:** Decode the five defined escapes in a single pass in the shared preview adapter, then keep rendering a plain React text node. Verify the visible punctuation on a document longer than 40 bytes, including text that already contains the literal sequence `&amp;`. Check both Session files and the result card.

---

_Reviewed: 2026-12-17T21:17:20Z_
_Reviewer: the agent (gsd-code-reviewer)_
_Depth: standard_
