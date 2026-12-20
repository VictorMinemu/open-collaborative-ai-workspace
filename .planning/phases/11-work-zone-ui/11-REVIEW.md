---
phase: 11-work-zone-ui
reviewed: 2026-12-17T21:19:06Z
depth: standard
files_reviewed: 148
files_reviewed_list:
  - apps/api/src/app.ts
  - apps/api/src/authz.int.test.ts
  - apps/api/src/modules/ai-chat/index.ts
  - apps/api/src/modules/ai-chat/session-usage.ts
  - apps/api/src/modules/ai-chat/usage-attempts.ts
  - apps/api/src/modules/device/hub.ts
  - apps/api/src/modules/device/index.ts
  - apps/api/src/modules/device/link.ts
  - apps/api/src/modules/device/session-files.int.test.ts
  - apps/api/src/modules/device/session-files.ts
  - apps/api/src/modules/model-proxy/usage-attempts.int.test.ts
  - apps/api/src/modules/notice/approval-alerts.ts
  - apps/api/src/modules/notice/routes.ts
  - apps/api/src/modules/notice/service.ts
  - apps/api/src/modules/work-session/controller.ts
  - apps/api/src/modules/work-session/desktop-alerts.int.test.ts
  - apps/api/src/modules/work-session/file-authority.ts
  - apps/api/src/modules/work-session/history.ts
  - apps/api/src/modules/work-session/host-files.int.test.ts
  - apps/api/src/modules/work-session/host-files.ts
  - apps/api/src/modules/work-session/index.ts
  - apps/api/src/modules/work-session/prompt-identity.ts
  - apps/api/src/modules/work-session/prompt-references.int.test.ts
  - apps/api/src/modules/work-session/queue-order.ts
  - apps/api/src/modules/work-session/routes.ts
  - apps/api/src/modules/work-session/service.ts
  - apps/api/src/modules/work-session/session-editor.int.test.ts
  - apps/api/src/modules/work-session/session-usage.int.test.ts
  - apps/api/src/modules/work-session/start.ts
  - apps/api/src/modules/work-session/steer.ts
  - apps/api/src/modules/work-session/transcript.ts
  - apps/api/src/modules/work-session/viewer-fields.int.test.ts
  - apps/api/src/upgrade.int.test.ts
  - apps/desktop/e2e/smoke.e2e.ts
  - apps/desktop/e2e/support/work-zone-editor-daemon.mjs
  - apps/desktop/e2e/work-zone-alerts.ts
  - apps/desktop/e2e/work-zone-coordination.ts
  - apps/desktop/e2e/work-zone-editor.ts
  - apps/desktop/src/main/control-client.test.ts
  - apps/desktop/src/main/control-client.ts
  - apps/desktop/src/main/index.ts
  - apps/desktop/src/main/session-editor.test.ts
  - apps/desktop/src/main/session-editor.ts
  - apps/desktop/src/main/workspace-origin.ts
  - apps/desktop/src/main/workspace-transport.test.ts
  - apps/desktop/src/main/workspace-transport.ts
  - apps/desktop/src/preload/main.ts
  - apps/desktop/src/shared/channels.ts
  - apps/desktop/src/shared/desktop-api.d.ts
  - apps/desktop/src/shared/ipc.test.ts
  - apps/desktop/src/shared/ipc.ts
  - apps/local-runtime/scripts/build-bundle.mjs
  - apps/local-runtime/src/bundle.test.ts
  - apps/local-runtime/src/control-socket.ts
  - apps/local-runtime/src/daemon.test.ts
  - apps/local-runtime/src/daemon.ts
  - apps/local-runtime/src/device-link.ts
  - apps/local-runtime/src/session-editor.test.ts
  - apps/local-runtime/src/session-editor.ts
  - apps/local-runtime/src/session-inventory.test.ts
  - apps/local-runtime/src/session-inventory.ts
  - apps/web/components/notifications/os-notifier.test.tsx
  - apps/web/components/notifications/os-notifier.tsx
  - apps/web/components/skills/surfaces-wiring.test.tsx
  - apps/web/components/work-zone/activity-panel.test.tsx
  - apps/web/components/work-zone/activity-panel.tsx
  - apps/web/components/work-zone/browser/browser-status-chip.test.tsx
  - apps/web/components/work-zone/changes-panel.test.tsx
  - apps/web/components/work-zone/changes-panel.tsx
  - apps/web/components/work-zone/composer.tsx
  - apps/web/components/work-zone/event-stream.tsx
  - apps/web/components/work-zone/file-mentions.test.ts
  - apps/web/components/work-zone/file-mentions.ts
  - apps/web/components/work-zone/files-panel.test.tsx
  - apps/web/components/work-zone/files-panel.tsx
  - apps/web/components/work-zone/open-in-editor.tsx
  - apps/web/components/work-zone/patch-rows.test.ts
  - apps/web/components/work-zone/patch-rows.ts
  - apps/web/components/work-zone/prompt-state.test.ts
  - apps/web/components/work-zone/prompt-state.ts
  - apps/web/components/work-zone/queue-panel.test.tsx
  - apps/web/components/work-zone/queue-panel.tsx
  - apps/web/components/work-zone/queued-bubbles.test.tsx
  - apps/web/components/work-zone/queued-bubbles.tsx
  - apps/web/components/work-zone/session-footer.tsx
  - apps/web/components/work-zone/session-panels.test.tsx
  - apps/web/components/work-zone/session-panels.tsx
  - apps/web/components/work-zone/session-people.test.tsx
  - apps/web/components/work-zone/session-people.tsx
  - apps/web/components/work-zone/session-usage.test.tsx
  - apps/web/components/work-zone/session-usage.tsx
  - apps/web/components/work-zone/session-view.test.ts
  - apps/web/components/work-zone/session-view.tsx
  - apps/web/components/work-zone/steer.test.ts
  - apps/web/components/work-zone/steer.ts
  - apps/web/components/work-zone/stream-modes.test.ts
  - apps/web/components/work-zone/stream-modes.ts
  - apps/web/components/work-zone/terminal-output.test.ts
  - apps/web/components/work-zone/terminal-output.ts
  - apps/web/components/work-zone/terminal-panel.tsx
  - apps/web/components/work-zone/timeline-rows.test.tsx
  - apps/web/components/work-zone/timeline-rows.tsx
  - apps/web/components/work-zone/visibility/visibility-chip.tsx
  - apps/web/components/work-zone/visibility/visibility-panel.test.tsx
  - apps/web/components/work-zone/visibility/visibility-panel.tsx
  - apps/web/lib/desktop.ts
  - apps/web/lib/notice-queries.ts
  - apps/web/lib/os-notifications.test.ts
  - apps/web/lib/os-notifications.ts
  - apps/web/lib/use-live-session.test.ts
  - apps/web/lib/use-live-session.ts
  - apps/web/lib/use-work-live.ts
  - apps/web/lib/visibility-queries.ts
  - apps/web/lib/work-session-files.test.ts
  - apps/web/lib/work-session-files.ts
  - apps/web/lib/workzone-queries.test.ts
  - apps/web/lib/workzone-queries.ts
  - e2e/support/screenshots.ts
  - e2e/support/work-zone-access.ts
  - e2e/support/work-zone-device.test.ts
  - e2e/support/work-zone-device.ts
  - e2e/tests/notifications.spec.ts
  - e2e/tests/work-zone-access.spec.ts
  - e2e/tests/work-zone-browser.spec.ts
  - e2e/tests/work-zone-changes.spec.ts
  - e2e/tests/work-zone-coordination.spec.ts
  - e2e/tests/work-zone-layout.spec.ts
  - e2e/tests/work-zone-mentions.spec.ts
  - e2e/tests/work-zone-panels.spec.ts
  - e2e/tests/work-zone-people.spec.ts
  - e2e/tests/work-zone-queue.spec.ts
  - e2e/tests/work-zone-session-owners.spec.ts
  - e2e/tests/work-zone-steer.spec.ts
  - e2e/tests/work-zone-timeline.spec.ts
  - e2e/tests/work-zone-usage.spec.ts
  - e2e/tests/work-zone-visibility.spec.ts
  - e2e/tests/work-zone.spec.ts
  - packages/contracts/src/desktop-operations.ts
  - packages/contracts/src/device-link.ts
  - packages/contracts/src/local-control.test.ts
  - packages/contracts/src/local-control.ts
  - packages/contracts/src/notices.ts
  - packages/contracts/src/session-events.ts
  - packages/contracts/src/work-session.ts
  - packages/db/drizzle/20261216110000_work_prompt_references/migration.sql
  - packages/db/src/schema/app.ts
  - packages/db/src/work-prompt-references.int.test.ts
  - packages/protocol/src/index.ts
findings:
  critical: 9
  warning: 3
  info: 0
  total: 12
status: issues_found
---

# Phase 11: Code Review Report

**Reviewed:** 2026-12-17T21:19:06Z  
**Depth:** standard  
**Files Reviewed:** 148  
**Status:** issues_found

## Narrative Findings (AI reviewer)

## Summary

A service-host handoff can leave a completed turn without its final answer. Ordinary session refreshes can disable queue actions or discard drafts. Resizing can erase a pending edit and discard live terminal output. The installed Share dialog cannot submit changes, and an offline Files sheet loses its close button. Late receipts do not reliably update other readers, and the installed runtime lacks the editor registration provider required by DESK-07.

This was a read-only review of the integrated workspace. The inventory covers Phase 11 paths examined, including targeted sections of large shared modules and test fixtures. I also traced direct callers and dependencies. I compared the Phase 08–10 reviews and excluded their checkout, replay and pending-send cases. The checks below are proposed regressions. I did not run builds, tests, devices or native editors.

## Critical Issues

### CR-01: [BLOCKER] Assign to me can leave a completed turn without its answer or usage

**File:** `apps/api/src/modules/work-session/assign.ts:129-135,261-273`, `apps/api/src/modules/work-session/execution-grant.ts:33-46,50-65,88-116`, `apps/api/src/modules/work-session/service.ts:950-960,1196-1206,5919-5950,6015-6017,6170-6187,6309-6311,6648-6666`, `apps/api/src/modules/device/link.ts:308-313`, `apps/local-runtime/src/daemon.ts:1677-1679,2189-2191`, `apps/local-runtime/src/usage-receipts.ts:106-108`

**Issue:** A transfer deliberately leaves the turn running and changes `createdBy`. The grant and issued command still name the original owner. Both `matchesIssuedAttempt` and `assistantAttempt` compare that identity with the new owner. A current daemon's subsequent answer segments, final message and command events fail these checks. Stop reports a changed turn and a new approval cannot attach. A matching completion can still mark the prompt completed. Direct usage fails the same comparison and even a negative acknowledgement drops the receipt from the device outbox. This can happen with both participants still reading the same session and the same device connected throughout.

**Fix:** Bind completion, output and accounting for an already issued attempt to its immutable grant and matching command, including the original payer and device generation. Keep fresh permission checks for the current participant, approvals and any new dispatch. Distinguish a confirmed transfer from a superseded attempt. Preserve an unresolved receipt for reconciliation when appropriate.

**Regression check:** Extend `apps/api/src/modules/work-session/assign.int.test.ts:461-497` past the running-state assertion. Transfer a direct turn after its first checkpoint, finish on the same link and deliver its receipt twice. Verify one final answer live and after reload, one completed command and one charge to the original payer. In separate runs exercise Stop and an approval after the handoff.

### CR-02: [BLOCKER] A normal installed desktop cannot offer Open in editor

**File:** `apps/local-runtime/src/cli.ts:786-790`, `apps/local-runtime/src/daemon.ts:568,1016,2172-2182`, `apps/local-runtime/src/session-editor.ts:169-171`, `apps/web/components/work-zone/open-in-editor.tsx:32-47,115-118`, `apps/local-runtime/scripts/build-bundle.mjs:191-217`, `apps/desktop/e2e/support/work-zone-editor-daemon.mjs:25-40`

**Issue:** The ordinary daemon startup never supplies `editorQualifier`. Without it the daemon omits the editor capability and refuses requests. Files and Changes hide the action when no destination qualifies. Only the isolated smoke build injects a provider, which records a fingerprint. An installed, eligible host therefore has no path to either editor even in the foreground. Plan 11-19 already records native qualification as open. A successful rerun with the spy would still leave the production dependency missing.

**Fix:** Wire verified native registration providers into the supervised production startup for each supported platform under ADR-0093. Keep unavailable or unverified handlers disabled and keep the smoke provider isolated.

**Regression check:** Exercise the ordinary packaged runtime on each supported OS with a verified VS Code or Cursor registration. Confirm a deliberate action from Files and Changes opens the selected file exactly once. Removing or replacing the registration must withdraw the choice or refuse the open.

### CR-03: [BLOCKER] A newer live event can leave all queue actions unavailable

**File:** `apps/web/lib/workzone-queries.ts:805-817,1663-1697,1741-1744`, `apps/web/lib/use-live-session.ts:207-225,243-261,302-334,365-370,407-413,580-586,610-619,687-700`, `apps/web/components/work-zone/session-view.tsx:397-409,529`

**Issue:** Every detail read allocates a new action map because structural sharing is disabled. If a later answer or tool event overtakes an approval read with the same queue revision, the reducer accepts only the approval slice or keeps its old state. The query now contains a different action map. `queueWithRights` requires object identity, so edit, cancel and reorder disappear despite unchanged rows and rights. The newer event can advance the stream without scheduling a replacement read. The same race after a private access refresh can strand `rightsPending`. A checkpoint advances `lastSeq` while its content is deliberately withheld. A delayed GET at the prior sequence then returns the pending state unchanged, with no replacement GET. Neither case requires a sequence gap.

**Fix:** Commit the authorized row and action projection together for a read that covers the required queue and permission revisions, retaining the newer stream tail. If that cannot be established, schedule a replacement detail read and withhold controls until it succeeds. Preserve the check against revoked permissions.

**Regression check:** Extend `apps/web/lib/use-live-session.test.ts:484-530` with a waiting editable row and two independently parsed action maps. Deliver the sequence 8 message before the sequence 7 approval response and evaluate `queueWithRights` as the view does. The answer and authorized approval must remain visible and queue actions must recover without another event. Repeat with edit permission removed. In the pending-rights test at lines 213-223 let the first GET end at sequence 6, require another authorized read through 7 and verify the next checkpoint appears.

### CR-04: [BLOCKER] A background read failure discards unsent work

**File:** `apps/web/lib/use-live-session.ts:485-495,580-586,668-676`, `apps/web/lib/workzone-queries.ts:851-861`, `apps/web/components/work-zone/session-view.tsx:232-245,257-291`, `apps/web/components/work-zone/composer.tsx:148-154,311-338`, `apps/web/components/work-zone/queue-panel.tsx:255-269`

**Issue:** Once a background detail read exhausts its retries, even a transient server error clears live state and replaces the loaded session with the unreachable screen. The composer text and queued edit live inside that unmounted tree. Retry builds a fresh tree. The first-prompt handoff restores only its own initial draft. A person can lose text without ever pressing Send or Save, including during an automatic usage refresh.

**Fix:** Distinguish a failed background refresh from a first load or a definitive access loss. Preserve unsent text in memory for the same login, session and prompt across transient failure. Keep actions and private selections unavailable until authority is confirmed again. Discard drafts on removal, viewer change or loss of the relevant right.

**Regression check:** Type a draft, trigger a silent detail refresh, return 503 through the retry budget, then restore the same authorized snapshot. Verify the text survives and no mutation runs. Repeat for a queued edit, then verify that a 403 or a different login clears it.

### CR-05: [BLOCKER] Crossing the dock breakpoint erases queue edits and focus

**File:** `apps/web/components/work-zone/session-view.tsx:449,829-853`, `apps/web/components/work-zone/session-panels.tsx:301-308,496-515,537-597`, `apps/web/components/work-zone/queue-panel.tsx:255-301,800-845`

**Issue:** Moving between the dock and sheet replaces the parent of the whole queue. The row owns its edit target, text and conflict flag, so a resize or zoom across 1280 CSS pixels destroys all three. Focus recovery only looks for labeled buttons and otherwise selects the tab. A keyboard user can lose both their draft and the pending conflict review while the underlying prompt remains editable.

**Fix:** Keep the editor state above the responsive branch, keyed by viewer, session and prompt. Preserve the opening revision, conflict state and caret. Restore focus by stable row ID and control type after mounting. Clear the draft on cancellation, successful save, removal or confirmed rights loss.

**Regression check:** Combine the resizing loop in `e2e/tests/work-zone-panels.spec.ts:160-165` with the conflict case in `e2e/tests/work-zone-queue.spec.ts:279-309`. Resize 1440 → 1279 → 1440 while editing, then again after a 409. Require retained text, focus, selection and the explicit retry step before one successful write.

### CR-06: [BLOCKER] The installed Share dialog cannot search for people or save an audience

**File:** `apps/web/components/work-zone/session-view.tsx:683-688,1134-1138`, `apps/web/components/work-zone/visibility/visibility-panel.tsx:774-785,829-858`, `apps/web/lib/visibility-queries.ts:187-191,228-241`, `apps/web/lib/api.ts:99-115`, `packages/contracts/src/desktop-operations.ts:768,801-803,863-865,888-890`, `apps/api/src/modules/work-session/visibility.ts:744-764,835-845`

**Issue:** The installed primary renderer can load the audience and expose editing when both server decisions permit it. The bridge registers the current visibility GET and a different people lookup for project creation. It omits the existing session's `GET /work-sessions/:id/visibility/people` and `PUT /work-sessions/:id/visibility`. Request parsing therefore rejects searches, audience changes and Undo locally. Browser coverage of these actions does not cross the installed bridge.

**Fix:** Register the two exact primary operations with the API's search, request and response schemas. Keep secondary windows excluded. Honor the same fresh audience and viewer checks for Undo.

**Regression check:** Exercise the installed renderer with two members. Search for a person, change the audience, narrow it and undo it. Check that each action reaches the matching API route once and the second member's session reflects the change. Run the read-only case without editing controls.

### CR-07: [BLOCKER] A late receipt can leave an open session showing obsolete token totals

**File:** `apps/api/src/modules/ai-chat/session-usage.ts:36-45,61-69,80-110`, `apps/api/src/modules/work-session/service.ts:5802-5806`, `apps/api/src/modules/work-session/execution-grant.ts:76-111`, `apps/api/src/modules/ai-chat/usage-attempts.ts:320-337`, `apps/web/lib/use-live-session.ts:453-503,533-542`, `apps/web/lib/workzone-queries.ts:554-585,866-875`, `apps/web/components/work-zone/session-usage.tsx:137-146`

**Issue:** Only the payer sees pending coverage. The receipt handler settles the ledger without invalidating open session detail. A second reader whose last GET preceded settlement therefore sees the old total, has no retry button and receives no focus refresh. The payer can also exhaust all five reads during a long turn. If pending stays true, completion does not restart the timer. Plan 11-15 expects an accepted final receipt to update the current view without another prompt.

**Fix:** Trigger a neutral detail invalidation for eligible readers after a new settlement commits. Carry no cost, receipt or payer information in that signal. Reuse the viewer-bound GET and keep retries bounded. If polling is retained, start the post-turn budget at completion and provide a refresh path for session totals independent of personal cost coverage.

**Regression check:** In `e2e/tests/work-zone-usage.spec.ts:559-582`, the previous payer has no pending flag and the test reloads before checking 182 tokens. Keep both authorized windows open, hold the final receipt until all completion reads finish and release it twice. Verify both totals update without reload, each cost remains personal and there is one ledger entry per attempt. Repeat with a turn longer than 31 seconds.

### CR-08: [BLOCKER] Losing the live connection can leave a blank Files sheet without a close control

**File:** `apps/web/lib/workzone-queries.ts:1663-1697,1806-1821`, `apps/web/lib/use-live-session.ts:207-225,668-675`, `apps/web/components/work-zone/session-panels.tsx:43-56,128-131,347-357,402-403,469-494,579-596`

**Issue:** During a connection loss the session remains mounted with `rightsPending`. Files stays selected but is absent from the allowed tabs. The close effect explicitly waits for that flag to clear, while the tab component returns null before rendering its close button. The mobile sheet is still open with its built-in close control disabled. It can cover a narrow viewport with an empty dialog for the whole outage. Desktop users get an empty dock.

**Fix:** Close Files and restore focus as soon as its contents are withdrawn, or retain an accessible shell with an explanation and a visible Close button while checking. Keep file names and selections cleared throughout.

**Regression check:** Extend `e2e/tests/work-zone-panels.spec.ts:931-960` by disconnecting the viewing browser with Files selected. Keep the connection down. At 320 CSS pixels and in the dock, verify that no old file is visible and that a touch or keyboard user can immediately return to the conversation.

### CR-09: [BLOCKER] A layout change drops terminal output and suppresses subsequent chunks

**File:** `apps/web/components/work-zone/session-view.tsx:449,829-853`, `apps/web/components/work-zone/session-panels.tsx:234-237,569-597`, `apps/web/components/work-zone/terminal-panel.tsx:10-16`, `apps/web/components/work-zone/terminal-output.ts:93-96,149-163`, `apps/web/lib/use-live-session.ts:204-207,563-567`

**Issue:** The terminal subscription belongs to the rendered tab. Crossing 1280 CSS pixels replaces that subtree even when Terminal stays selected. Its layout-effect cleanup clears the batch and the only copy of received output. The next chunk for the same command starts at a positive byte offset. The empty reader expects zero, marks the stream omitted and ignores the remaining chunks. The user cannot recover the lost bytes by reloading.

**Fix:** Own the reader above the dock and sheet branches. Tie its lifetime to the authorized session, selected tab, connection and command. Keep clearing on a real close, tab change, revocation or disconnect. Preserve the offset and scroll position when only the presentation changes.

**Regression check:** In `e2e/tests/work-zone-panels.spec.ts:480-528`, the current reflow occurs after the output was deliberately cleared. Instead, resize between two chunks of one active stream in both directions and verify the entire output appears once without a false gap. Verify an actual close or grant withdrawal still clears it.

## Warnings

### WR-01: [WARNING] The composer predicts the wrong position ahead of low-priority prompts

**File:** `apps/web/components/work-zone/session-view.tsx:497,807-811`, `apps/web/components/work-zone/composer.tsx:499-507`, `apps/web/components/work-zone/steer.ts:86-92`, `apps/web/components/work-zone/prompt-state.ts:12-27`, `apps/api/src/modules/work-session/start.ts:1155-1185,1233-1235`, `packages/db/src/schema/app.ts:3012-3013`, `apps/api/src/modules/work-session/queue-order.ts:128-145,162-193`

**Issue:** When Steer is unavailable the hint always adds one to the total waiting count. With one running turn and one unpinned Low item, the hint says “#2 in queue”. The server inserts the new Normal prompt ahead of Low, at #1. Someone planning a sequence of dependent tasks sees the wrong execution order before sending.

**Fix:** Keep the total count for the queue badge. Derive the projected Normal position from the same waiting rows, counting Run next, High and Normal ahead of the new row. Withhold an exact prediction while the queue is being refreshed.

**Regression check:** Move the hint assertion from `e2e/tests/work-zone-queue.spec.ts:138-150,406-417` into the mixed-priority cases at lines 320-337 as well. Compare it to the admitted position before and after pinning a Low row.

### WR-02: [WARNING] Steer can submit twice across surfaces or silently ignore an enabled button

**File:** `apps/web/components/work-zone/queue-panel.tsx:75-80,166-194,208-230,395-399,549-561,763-769`, `apps/web/components/work-zone/queued-bubbles.tsx:270-280,337-354`, `apps/web/components/work-zone/session-view.tsx:590-597,819-822`, `apps/web/components/work-zone/prompt-state.ts:53-55`, `apps/web/lib/workzone-queries.ts:1132-1143,1213-1224`

**Issue:** The shared revision lock covers edits and reordering. Steer uses separate mutation instances in the dock, timeline and empty-composer shortcut. While one request is held, a second surface can send another operation ID for the same intent. Inside the original surface, a different row can still show an enabled Steer button even though `steerQueued` returns immediately. The server's revision checks can reject duplicate requests. This finding concerns duplicate submissions and missing user feedback, without claiming duplicate execution.

**Fix:** Share one pending decision for the current viewer, session and queue revision across these controls, including keyboard shortcuts. Disable conflicting actions consistently until a new authorized revision or a confirmed refusal, and retain one operation ID for the pending intent.

**Regression check:** Extend `e2e/tests/work-zone-steer.spec.ts:368-386` by holding the first POST before forwarding it. Activate the same row in the other surface and press the empty-composer shortcut. Verify one POST, consistent disabled states and recovery after an explicit rejection.

### WR-03: [WARNING] Activity can report a tool as working after its turn has failed

**File:** `apps/local-runtime/src/claude/mapper.ts:431-436,513-524`, `apps/local-runtime/src/claude/claude-runtime.ts:1820-1839`, `apps/web/components/work-zone/event-stream.tsx:195-213,225-256`, `apps/web/components/work-zone/activity-panel.tsx:44-51,64-83`

**Issue:** If the runtime ends after a tool starts and before it returns a result, the adapter can emit a failed or interrupted prompt completion without a tool completion. The timeline leaves the tool's result unset. Activity converts every unset result into “Working”, even when it has grouped that step under a finished turn. Viewers can wait for work that has already stopped.

**Fix:** Use the containing turn's terminal state when labeling an unresolved step. Reserve “Working” for an active turn and show an interrupted or unknown outcome when no tool result was observed.

**Regression check:** In `apps/web/components/work-zone/activity-panel.test.tsx:11-28,72-98`, omit the final tool completion and end its turn first with a failure, then an interruption. Neither the live projection nor replay should list an active tool. Keep the in-progress case while its turn remains open.

---

_Reviewed: 2026-12-17T21:19:06Z_  
_Reviewer: gsd-code-reviewer_  
_Depth: standard_
