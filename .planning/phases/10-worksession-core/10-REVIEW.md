---
phase: 10-worksession-core
reviewed: 2026-12-17T20:52:15Z
depth: standard
files_reviewed: 57
files_reviewed_list:
  - apps/api/src/lib/jobs.test.ts
  - apps/api/src/lib/jobs.ts
  - apps/api/src/modules/device/auth.ts
  - apps/api/src/modules/device/hub.ts
  - apps/api/src/modules/device/resume.int.test.ts
  - apps/api/src/modules/realtime/gateway.ts
  - apps/api/src/modules/realtime/service.ts
  - apps/api/src/modules/work-session/approval-expiry.ts
  - apps/api/src/modules/work-session/auto-archive.int.test.ts
  - apps/api/src/modules/work-session/auto-archive.ts
  - apps/api/src/modules/work-session/bot-dispatch.int.test.ts
  - apps/api/src/modules/work-session/checkpoint.int.test.ts
  - apps/api/src/modules/work-session/continuity.int.test.ts
  - apps/api/src/modules/work-session/controller.ts
  - apps/api/src/modules/work-session/follow-notices.int.test.ts
  - apps/api/src/modules/work-session/follow-notices.ts
  - apps/api/src/modules/work-session/follow.ts
  - apps/api/src/modules/work-session/history.int.test.ts
  - apps/api/src/modules/work-session/history.ts
  - apps/api/src/modules/work-session/interrupt-order.int.test.ts
  - apps/api/src/modules/work-session/lifecycle.int.test.ts
  - apps/api/src/modules/work-session/power-resume.int.test.ts
  - apps/api/src/modules/work-session/prompt-identity.ts
  - apps/api/src/modules/work-session/queue-order.int.test.ts
  - apps/api/src/modules/work-session/queue-order.ts
  - apps/api/src/modules/work-session/recovery.int.test.ts
  - apps/api/src/modules/work-session/relay-order.int.test.ts
  - apps/api/src/modules/work-session/routes.ts
  - apps/api/src/modules/work-session/scratch-expiry.ts
  - apps/api/src/modules/work-session/service.ts
  - apps/api/src/modules/work-session/start.ts
  - apps/api/src/modules/work-session/states.ts
  - apps/api/src/modules/work-session/steer.ts
  - apps/api/src/modules/work-session/transcript.ts
  - apps/api/src/modules/work-session/viewer-fields.ts
  - apps/api/src/workzone.int.test.ts
  - apps/local-runtime/src/claude/claude-runtime.ts
  - apps/local-runtime/src/codex/codex-runtime.ts
  - apps/local-runtime/src/daemon.ts
  - apps/local-runtime/src/device-link.ts
  - apps/web/components/work-zone/composer.tsx
  - apps/web/components/work-zone/prompt-state.ts
  - apps/web/components/work-zone/queue-panel.tsx
  - apps/web/components/work-zone/session-view.tsx
  - apps/web/lib/live-answers.ts
  - apps/web/lib/realtime.tsx
  - apps/web/lib/use-live-session.test.ts
  - apps/web/lib/use-live-session.ts
  - apps/web/lib/use-work-live.ts
  - apps/web/lib/workzone-queries.ts
  - e2e/tests/work-zone-replay.spec.ts
  - packages/db/drizzle/20261216104000_work_archive/migration.sql
  - packages/db/sql/post-migrate.sql
  - packages/db/src/jobs-schema.ts
  - packages/realtime-client/src/client.test.ts
  - packages/realtime-client/src/client.ts
  - packages/realtime-client/src/presence.ts
findings:
  critical: 4
  warning: 0
  info: 0
  total: 4
status: issues_found
---

# Phase 10: Code Review Report

**Reviewed:** 2026-12-17T20:52:15Z  
**Depth:** standard  
**Files Reviewed:** 57  
**Status:** issues_found

## Summary

Four blockers affect ordinary Work Zone use. A viewer can lose live updates, a refused command can hold up the next author, a reconnect can discard a completed answer, and submitting one prompt can erase the next draft.

This static review covered selected paths in the uncommitted integration, including excerpts of large shared files, tests as evidence and the web realtime hook as a caller. The list above records the files examined. The 244-path inventory was broader than this review. Queue order, execution ownership, session lifecycle, retention and replay were the focus. No builds, tests, live runtimes or sleep and wake exercises were run. The scenarios below are proposed regression checks.

## Narrative Findings (AI reviewer)

## Critical Issues

### CR-01: [BLOCKER] A resync leaves the open session disconnected from live answers

**File:** `packages/realtime-client/src/client.ts:474-476,492-494,505-519`, `apps/web/lib/use-live-session.ts:281-283,653-666`, `apps/web/lib/realtime.tsx:508-542`

**Issue:** After a Work Zone resync the client waits for a replacement cursor and ignores subsequent deliveries for that topic. The web callback refreshes the HTTP snapshot but preserves the original subscription cursor. The hook keeps the subscription and never calls `setLastSeq` with the snapshot's new sequence. An answer arriving after that read can stay invisible until the viewer reconnects or reloads. The unit test supplies the cursor itself in `packages/realtime-client/src/client.test.ts:57-79`. The browser test reloads before the next final in `e2e/tests/work-zone-replay.spec.ts:228-233`.

**Fix:** Track which active subscription requested resync. On successful replacement of that session's snapshot, install its actual `lastSeq` on the same client and topic and resume replay from that sequence. Ignore stale responses for a previous session or subscription. Extend the browser test to receive another checkpoint and final before any reload.

### CR-02: [BLOCKER] Replacing a connection can strand a refused prompt ahead of other authors

**File:** `apps/api/src/modules/device/hub.ts:1822-1847,2233-2263,2302`, `apps/api/src/modules/device/auth.ts:136-151`, `apps/api/src/modules/work-session/service.ts:3915-3922,5025-5028,5307-5319`

**Issue:** The hub commits the command receipt before the separate transaction that applies its outcome to the session. If a replacement socket becomes current in between, the old connection's handler can no longer apply the refusal. The command is already failed, so the new connection's receipt query for sent commands skips it. A live runtime also skips missing-runtime recovery. A prompt refused before execution has no later turn completion to release its dispatched row. The next person's queued prompt can then wait indefinitely.

**Fix:** Persist the receipt and session transition atomically in the established lock order, or record an unapplied outcome in the receipt transaction and drain it idempotently before dispatch resumes. Exercise a pre-execution refusal, switch connections after the receipt commit and verify the first prompt fails and the second author's prompt starts exactly once.

### CR-03: [BLOCKER] Recovery starts a replacement before the old runtime's retained events arrive

**File:** `apps/local-runtime/src/daemon.ts:4372-4378`, `apps/local-runtime/src/device-link.ts:881-903,914-929`, `apps/api/src/modules/device/hub.ts:1760-1786`, `apps/api/src/modules/work-session/service.ts:3774-3776,3893-3930,5889-5891,5910-5915,6293-6303,6831-6854`, `apps/api/src/modules/work-session/states.ts:28`

**Issue:** A runtime that finishes while disconnected leaves the active session inventory even though the link still has its final events. The daemon advertises retained events separately and delivers them after the resume acknowledgement. The API runs missing-runtime recovery before that acknowledgement. It can fail the original attempt and put the session back into provisioning before receiving the saved answer and completion. The attempt checks then reject those events, while the old terminal state can still close a provisioning session. The terminal case in `apps/api/src/modules/device/resume.int.test.ts:369-382` starts with the terminal state already committed.

**Fix:** For an absent runtime with retained frames, defer failure and relaunch until the API has reconciled the old attempt through a declared replay endpoint or an explicit replay-complete signal. Keep execution stopped during reconciliation. Test an empty active inventory with a retained final answer, completion and terminal state. Verify one answer, one completion and no launch before reconciliation.

### CR-04: [BLOCKER] A pending send can erase the next draft

**File:** `apps/web/components/work-zone/composer.tsx:171-188,210-215,347-376,398-405,600-612`

**Issue:** A normal prompt without file references sets the mutation pending but leaves the text area editable. The read-only flag tracks reference checking. If the writer starts typing a second prompt before the first response arrives, the success handler unconditionally clears the current text and mention state. A pending slash command also clears text on return. The second draft is lost even though it was never submitted.

**Fix:** Capture a draft revision at submission and clear only the submitted revision when the request settles. Keep any later text and mention edits. Alternatively, make every draft input read-only for the full request. Add a delayed-response test that submits A, types B while A is pending and verifies B survives both queue and slash-command responses.

---

_Reviewed: 2026-12-17T20:52:15Z_  
_Reviewer: gsd-code-reviewer_  
_Depth: standard_
