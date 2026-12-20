---
phase: 08-device-trust-protocol-and-work-zone-permissions
reviewed: 2026-12-17T20:52:07Z
depth: standard
files_reviewed: 53
files_reviewed_list:
  - apps/api/src/modules/device/auth.ts
  - apps/api/src/modules/device/device-grant.ts
  - apps/api/src/modules/device/device-identity.ts
  - apps/api/src/modules/device/device-proof.ts
  - apps/api/src/modules/device/device-views.int.test.ts
  - apps/api/src/modules/device/enroll.ts
  - apps/api/src/modules/device/hub.ts
  - apps/api/src/modules/device/index.ts
  - apps/api/src/modules/device/key-rotation.int.test.ts
  - apps/api/src/modules/device/link.ts
  - apps/api/src/modules/device/pairing.ts
  - apps/api/src/modules/device/relay.ts
  - apps/api/src/modules/device/revoke-races.int.test.ts
  - apps/api/src/modules/device/routes.ts
  - apps/api/src/modules/device/token.ts
  - apps/api/src/modules/organization/permissions/policy.ts
  - apps/api/src/modules/organization/permissions/resolve.ts
  - apps/api/src/modules/organization/permissions/service.ts
  - apps/api/src/modules/work-session/device-sessions.ts
  - apps/api/src/modules/work-session/facts.ts
  - apps/api/src/modules/work-session/service.ts
  - apps/desktop/src/main/config-store.test.ts
  - apps/desktop/src/main/config-store.ts
  - apps/desktop/src/main/enroll.test.ts
  - apps/desktop/src/main/enroll.ts
  - apps/desktop/src/main/index.ts
  - apps/desktop/src/renderer/onboarding/onboarding.ts
  - apps/desktop/src/shared/ipc.ts
  - apps/desktop/src/shared/runtime-state.ts
  - apps/desktop/src/shared/status.ts
  - apps/local-runtime/src/cli.ts
  - apps/local-runtime/src/config.ts
  - apps/local-runtime/src/daemon.test.ts
  - apps/local-runtime/src/daemon.ts
  - apps/local-runtime/src/device-key-store.ts
  - apps/local-runtime/src/device-link.test.ts
  - apps/local-runtime/src/device-link.ts
  - apps/local-runtime/src/device-signer.ts
  - apps/local-runtime/src/doctor.ts
  - apps/local-runtime/src/pair.test.ts
  - apps/local-runtime/src/pair.ts
  - apps/local-runtime/src/service-env.ts
  - apps/local-runtime/src/service/launchd.ts
  - apps/local-runtime/src/service/systemd.ts
  - apps/local-runtime/src/setup.ts
  - apps/web/components/settings/devices-settings.tsx
  - apps/web/components/settings/pair-approve-dialog.tsx
  - apps/web/lib/workzone-queries.ts
  - e2e/support/headless-server.ts
  - packages/contracts/src/device-link.ts
  - packages/contracts/src/device-pairing.ts
  - packages/contracts/src/permissions.ts
  - packages/protocol/src/index.ts
findings:
  critical: 5
  warning: 2
  info: 0
  total: 7
status: issues_found
---

# Phase 8: Code Review Report

**Reviewed:** 2026-12-17T20:52:07Z  
**Depth:** standard  
**Files Reviewed:** 53  
**Status:** issues_found

## Summary

The static review traced ordinary enrollment, device replacement, reconnect, revocation and Work Zone session flows against DEV-01, DEV-02, DEV-03 and DEV-06. The highest-impact failure leaves a device unable to complete pairing after an interrupted request.

The supplied inventory contains 246 entries. The list above covers 52 selected inventory files and the desktop status helper used by the menu. Large shared files and supporting tests were read in relevant sections. This review describes the working tree at inspection time. No builds, tests, live services or installed-host checks ran. Platform custody and headless service qualification remain open.

## Narrative Findings (AI reviewer)

## Critical Issues

### CR-01: An interruption before activation leaves pairing stuck in recovery

**BLOCKER**  
**File:** `apps/local-runtime/src/pair.ts:545-554,634-640,689-710`, `apps/desktop/src/main/config-store.ts:828-833`, `apps/api/src/modules/device/device-grant.ts:681-692`  
**Issue:** The client persists the recovery reference before checking the deadline, signing and sending completion. If it exits after that write and before sending the request, the approval stays unconsumed. On restart both clients select recovery, which needs a consumed approval. Desktop also refuses to discard the saved recovery request. Expiry cannot make that approval recoverable.  
**Fix:** Reconcile the exact saved approval on the server. Recover a committed binding. Once the server can atomically establish that the old attempt cannot commit, allow a fresh owner review for the same target. Retain the reference on ambiguous errors. Test a restart immediately after persistence as well as a lost response after commit.

### CR-02: Clock differences smaller than a second can prevent every reconnect

**BLOCKER**  
**File:** `apps/api/src/modules/device/token.ts:57-74`, `apps/api/src/modules/device/device-proof.ts:126-146`, `apps/api/src/modules/device/link.ts:118-134`, `apps/local-runtime/src/device-key-store.ts:512-538`, `apps/local-runtime/src/device-link.ts:742-748`  
**Issue:** The API sets a deadline exactly one full lifetime ahead of its clock. The runtime rejects any deadline beyond that same lifetime on its clock. With the API 250 ms ahead and a 20 ms delivery delay, the 60 s exchange challenge appears to have 60.23 s left. Every retry fails. Socket negotiation repeats the comparison and another API replica can reject a stored exchange for the same reason.  
**Fix:** Account for bounded clock skew when checking future issuance and maximum lifetime. Keep server expiry authoritative and retain the local elapsed-time timeout. Test both directions of clock offset across exchange, socket negotiation and separate issuing and verifying replicas.

### CR-03: Existing desktop users cannot start the legacy upgrade on Windows or Linux

**BLOCKER**  
**File:** `apps/desktop/src/shared/runtime-state.ts:9-25`, `apps/desktop/src/main/index.ts:506-529,1926-1940,2013-2024,2053-2056,2249-2250`  
**Issue:** An onboarded installation opens the workspace. An old token-only profile forces the status to offline, hiding Pair this computer. The shared Runtime menu offers Retry secure storage, which calls the same startup gate that refuses this profile. Only the macOS application menu independently opens pairing. The user cannot enter the requested upgrade using the Windows or Linux menu.  
**Fix:** Route the legacy state to onboarding from the shared Runtime and tray menus with an explicit upgrade action. Exercise an already onboarded legacy profile on each platform and verify that its device ID is retained.

### CR-04: Rotation and replacement leave active sessions running on an offline device

**BLOCKER**  
**File:** `apps/api/src/modules/device/device-identity.ts:196-205,255-258,331-339,372-374`, `apps/api/src/modules/device/hub.ts:492-506,3011-3036,3053-3065`, `apps/api/src/modules/work-session/service.ts:4042-4099`  
**Issue:** Changing the key sets the device offline and clears its connection before publishing the old generation's retirement. The old socket's grace callback requires an online row with its original key, generation and connection. It updates zero rows and skips the callback that parks sessions. If the owner waits to restart the daemon, the server continues to report active work on the disconnected host.  
**Fix:** Coordinate parking with the identity transition, or durably schedule it for the new offline generation. Check that the same generation is still offline and has no replacement connection before parking. Test delayed reconnect and a reconnect that wins the race for both change paths.

### CR-05: An offline revocation leaves no desktop route to pair again on Windows or Linux

**BLOCKER**  
**File:** `apps/api/src/modules/device/token.ts:118-123,160-173`, `apps/local-runtime/src/device-link.ts:655-675,764-802`, `apps/local-runtime/src/daemon.test.ts:3568-3581`, `apps/desktop/src/main/index.ts:469-476,1917-1943,2013-2024`, `apps/desktop/src/shared/status.ts:28-39`  
**Issue:** Revoke the device while the desktop is shut down. Its next exchange gets an ordinary rejection and backs off before any live socket can deliver the terminal close. The saved identity still appears paired. The shared menu only offers unpair for a locally recorded revocation, and the general unpair action is macOS-only. The owner cannot follow the instruction to pair again on Windows or Linux.  
**Fix:** Expose the existing confirmed local unpair action in the shared menu for a saved signed profile, including while disconnected. Preserve ordinary retries on transient rejection. Cover revoke while shut down, restart, explicit reset and a new pairing.

## Warnings

### WR-01: A failed session transition cannot be retried through device revocation

**WARNING**  
**File:** `apps/api/src/modules/device/routes.ts:443-449,468-496`, `apps/api/src/modules/work-session/service.ts:4088-4099`, `apps/api/src/modules/device/hub.ts:3016-3036,3065`  
**Issue:** Revocation commits before the separate transaction that fails in-flight work. If that transaction rolls back, the request fails after the device has already been revoked. A retry returns a conflict before reaching cleanup. The disconnect timer excludes revoked devices, so it cannot complete the missing transition either.  
**Fix:** Commit the session transition with revocation, or enqueue durable idempotent cleanup in the revocation transaction. Exercise a failed cleanup followed by retry and verify one terminal transition per session.

### WR-02: Project changes during resume can miss the current connection

**WARNING**  
**File:** `apps/local-runtime/src/daemon.ts:1540-1555,2228-2240,2342-2348,4969-4978`, `apps/local-runtime/src/device-link.ts:191-197,805-832,906-912,943-949`  
**Issue:** The daemon snapshots projects before awaiting capability and account collection and the resume acknowledgment. Adding or removing a project during that interval succeeds locally, but project sync exits while the link is unready. The link sends the earlier snapshot and the ready callback does not revisit it. The workspace can show the old project list until another change or reconnect.  
**Fix:** Track a project revision across initial snapshot and readiness. Send the latest list after readiness if the revision changed. Hold the resume acknowledgment in a test, change the registry, then verify the final project list without a second connection.

---

_Reviewed: 2026-12-17T20:52:07Z_  
_Reviewer: the agent (gsd-code-reviewer)_  
_Depth: standard_
