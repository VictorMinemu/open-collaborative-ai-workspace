---
phase: 09-desktop-shell-and-adapter-hardening
reviewed: 2026-12-17T20:52:10Z
depth: standard
files_reviewed: 72
files_reviewed_list:
  - .github/workflows/release.yml
  - apps/api/src/checkout-trace.int.test.ts
  - apps/api/src/modules/device/checkout-negotiation.int.test.ts
  - apps/api/src/modules/device/hub.ts
  - apps/api/src/modules/device/link.ts
  - apps/api/src/modules/work-session/bot-start.int.test.ts
  - apps/api/src/modules/work-session/checkout-admission.int.test.ts
  - apps/api/src/modules/work-session/checkout-conflict.int.test.ts
  - apps/api/src/modules/work-session/checkout-diff.int.test.ts
  - apps/api/src/modules/work-session/controls.ts
  - apps/api/src/modules/work-session/routes.ts
  - apps/api/src/modules/work-session/service.ts
  - apps/api/src/modules/work-session/start.ts
  - apps/api/src/modules/work-session/turn-mode.int.test.ts
  - apps/api/src/modules/work-session/visibility.ts
  - apps/desktop/e2e/desktop-continuity.e2e.ts
  - apps/desktop/e2e/power.e2e.ts
  - apps/desktop/e2e/support/desktop-continuity.ts
  - apps/desktop/e2e/support/workspace-application.ts
  - apps/desktop/scripts/build.mjs
  - apps/desktop/scripts/packaged-workspace.mjs
  - apps/desktop/scripts/runtime-inputs.mjs
  - apps/desktop/src/main/index.ts
  - apps/desktop/src/main/power.test.ts
  - apps/desktop/src/main/power.ts
  - apps/desktop/src/main/supervisor.ts
  - apps/desktop/src/main/workspace-transport.test.ts
  - apps/desktop/src/main/workspace-transport.ts
  - apps/desktop/src/shared/runtime-state.ts
  - apps/local-runtime/native/checkout/main.c
  - apps/local-runtime/scripts/build-bundle.mjs
  - apps/local-runtime/src/checkout-binding.test.ts
  - apps/local-runtime/src/checkout-binding.ts
  - apps/local-runtime/src/checkout-lifetime.test.ts
  - apps/local-runtime/src/checkout.test.ts
  - apps/local-runtime/src/checkout.ts
  - apps/local-runtime/src/claude/claude-runtime.test.ts
  - apps/local-runtime/src/claude/claude-runtime.ts
  - apps/local-runtime/src/codex/codex-runtime.test.ts
  - apps/local-runtime/src/codex/codex-runtime.ts
  - apps/local-runtime/src/codex/mode-policy.ts
  - apps/local-runtime/src/daemon.test.ts
  - apps/local-runtime/src/daemon.ts
  - apps/local-runtime/src/device-link.test.ts
  - apps/local-runtime/src/device-link.ts
  - apps/local-runtime/src/git.test.ts
  - apps/local-runtime/src/git.ts
  - apps/web/app/providers.tsx
  - apps/web/components/settings/settings-sidebar.tsx
  - apps/web/components/work-zone/checkout-choice.tsx
  - apps/web/components/work-zone/new-session-dialog.tsx
  - apps/web/components/work-zone/session-view.tsx
  - apps/web/desktop/client.test.tsx
  - apps/web/desktop/client.tsx
  - apps/web/desktop/conversations.tsx
  - apps/web/desktop/navigation.tsx
  - apps/web/desktop/operations.tsx
  - apps/web/desktop/resources.test.tsx
  - apps/web/desktop/router.tsx
  - apps/web/desktop/routes.test.tsx
  - apps/web/desktop/routes.tsx
  - apps/web/desktop/settings.tsx
  - apps/web/desktop/workspace.tsx
  - apps/web/lib/api.ts
  - apps/web/lib/upload.ts
  - apps/web/lib/workzone-queries.ts
  - packages/contracts/src/desktop-operations.ts
  - packages/contracts/src/desktop-transfer.ts
  - packages/contracts/src/desktop-workspace.ts
  - packages/contracts/src/work-session.ts
  - packages/db/drizzle/20261216090000_work_checkout/migration.sql
  - packages/db/src/schema/app.ts
findings:
  critical: 6
  warning: 1
  info: 0
  total: 7
status: issues_found
---

# Phase 09 code review

## Narrative Findings (AI reviewer)

## Summary

Six blockers affect starting work, resolving a waiting approval, recovering a checkout and using the installed project and session controls. A separate warning covers misleading connection errors.

This is a targeted static review of the current integration. The list records 72 inventory files inspected, including relevant sections of large shared modules and selected test cases. Additional callers are cited as supporting context. Coverage of the phase inventory is partial. No builds, test runs, service launches or native qualification were performed. Physical sleep, packaged upgrades and rollback, signing, keyring access and live vendor behavior remain unverified.

## Critical Issues

### CR-01 — Windows cannot start a local project session

**BLOCKER** · `apps/local-runtime/src/checkout.ts:345–352,592–600` · `apps/local-runtime/src/daemon.ts:2155–2175,4211–4235,4277` · `apps/local-runtime/native/checkout/main.c:732–734`

The writer support check accepts only macOS and Linux. A Windows daemon can list an installed runtime, but every registered project and scratch start needs a checkout lease. Arming that lease rejects Windows even if the API did not negotiate checkout reporting. The failure occurs before either adapter starts. The platform exclusion is explicit in `apps/local-runtime/src/checkout-lifetime.test.ts:201`.

**Fix** Implement and qualify the Windows writer lifetime supervisor, including descendant exit and owner loss. Until that path works, return a clear unavailable state for local execution. Keep the writer requirement in force. Exercise contention and successful restart on an installed Windows build.

### CR-02 — The installed client cannot answer a waiting Work Zone approval

**BLOCKER** · `packages/contracts/src/desktop-operations.ts:734–737,766–842` · `apps/web/desktop/workspace.tsx:30–31` · `apps/web/components/work-zone/session-view.tsx:777–790` · `apps/web/lib/workzone-queries.ts:1306–1313`

The installed session view displays the decision banner. Its mutation posts to `work-sessions/:id/approvals/:id`. The operation table only provides the unrelated general approval decision route. Request validation in `apps/web/lib/api.ts:106–115` fails before delivery. The session remains waiting even after successful wake. The continuity test checks the pending approval and then denies it through a separate owner API client at `apps/desktop/e2e/desktop-continuity.e2e.ts:591–595`, bypassing the broken action.

**Fix** Add the exact typed Work Zone decision operation with the session and approval IDs, the existing decision schema and the expected approval response. Resolve through the installed banner after wake and assert one decision and the subsequent state transition.

### CR-03 — Assignment strands an outstanding checkout decision

**BLOCKER** · `apps/api/src/modules/work-session/routes.ts:1044–1057,1326–1329` · `apps/api/src/modules/work-session/start.ts:290,340` · `apps/api/src/modules/work-session/service.ts:2249–2266,3861` · `apps/api/src/modules/work-session/assign.ts:41–45,57–87,129–135,195–221`

On a shared service host, another eligible member can take ownership of a provisioning session waiting for a checkout choice. Assignment changes `createdBy` and leaves the conflict outstanding. The original requester now fails the current-owner check. The new owner fails the personal checkout check because the creation audit record still names the original requester. Neither can retry, choose a copy or cancel through the checkout route. Reconnect skips the unresolved conflict.

**Fix** Include the pending conflict in the shared assignment decision for session detail, preview and the locked transfer. Refuse transfer while a choice is outstanding. Test two eligible members and a transfer racing a checkout decision, preserving the original creation record.

### CR-04 — A connection change can strand a newly allocated working copy

**BLOCKER** · `apps/local-runtime/src/daemon.ts:1587–1592,3078–3081,4203–4229` · `apps/local-runtime/src/checkout-binding.ts:228–249,272,292–301` · `apps/local-runtime/src/git.ts:614–621,637–648`

Git creates the session branch and working tree before the binding is published. If the original connection retires during that operation, the next admission check fails. Redelivery can replace the reply destination while the checkout offer still refers to the original connection. The error handler releases the lease only. A fresh attempt for the same session finds no binding and rejects the existing path, registration or branch. The user's copy choice cannot recover automatically.

**Fix** Persist verifiable allocation progress under the allocation lock and reconcile it on retry. Keep unrecognized trees ineligible for adoption. Test retiring the connection after Git creates the tree and before publication, then redeliver the same start and verify one usable copy and one writer.

### CR-05 — Installed session management actions cannot reach the API

**BLOCKER** · `apps/web/components/work-zone/session-view.tsx:679–691,1029–1037` · `apps/web/lib/workzone-queries.ts:1316–1343,1369–1379,1399–1407,1423–1434` · `packages/contracts/src/desktop-operations.ts:766–842`

The session menu uses the viewer's server permissions to offer Rename, Archive, Assign to me and Settle or Move back to active. The installed operation table omits the title patch, archive post, assignment preview and post, and both settlement writes. An authorized user can see a menu item and receive a connection error without sending a request.

**Fix** Register and validate the intended session operations individually, including the assignment preview. Suppress any deliberately unsupported controls in the installed menu. Exercise each enabled action through the installed renderer and check the refreshed session.

### CR-06 — New project exposes an unusable creation flow

**BLOCKER** · `apps/web/desktop/workspace.tsx:22–28` · `apps/web/components/work-zone/projects/projects-index.tsx:39–64` · `apps/web/lib/work-project-creation-queries.ts:30–49` · `packages/contracts/src/desktop-operations.ts:763–765`

The installed Projects page offers New project when the index grants creation. The dialog needs the creation targets, a creation POST and a status lookup. Only the index, parents and project detail reads are registered. An eligible member cannot complete a managed-folder creation through that dialog.

**Fix** Add the typed target, create and status operations for the permitted desktop flow. Gate the entry point if creation is intentionally unavailable. Verify the installed flow from opening the dialog through the new project's appearance in the index.

## Warnings

### WR-01 — Local operation validation appears as a network outage

**WARNING** · `apps/web/lib/api.ts:98–117,134–136`

The same catch handles local operation selection, body decoding, contract validation and transport failures. All failures except a DOM abort become a status-zero network error. A user sees “Can't reach the server” even when the request never left the renderer. Retrying cannot resolve an unsupported operation.

**Fix** Separate request construction and validation from transport handling. Map unsupported and invalid operations to distinct non-retryable errors. Retain connection recovery for transport failures and test that malformed input makes zero bridge calls.

---

_Reviewed 2026-12-17T20:52:10Z by gsd-code-reviewer at standard depth._
