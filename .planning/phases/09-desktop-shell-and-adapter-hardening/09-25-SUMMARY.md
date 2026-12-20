---
phase: 09-desktop-shell-and-adapter-hardening
plan: "25"
subsystem: desktop
tags: [electron, files, mini-apps, csp, postmessage, realtime]
requires:
  - phase: "09-06"
    provides: Fixed local workspace origin and verified package entry
  - phase: "09-24"
    provides: Bundled resources, shared React routes and typed desktop transfers
provides:
  - Session-bound Files preview mints and direct cookie-free frame loads
  - A fixed installed parent for the isolated mini-app viewer
  - Reviewed member mounts, release changes and withdrawal in a disposable desktop fixture
affects: ["09-26", "DESK-01"]
tech-stack:
  added: []
  patterns: [registered child origins, versioned permissions, opaque renderer handles, disposable local test stack]
key-files:
  created:
    - apps/api/src/desktop-preview.int.test.ts
    - apps/api/src/testing-desktop-viewers.ts
    - apps/desktop/e2e/support/preview-probe.ts
    - apps/desktop/e2e/workspace-viewers.e2e.ts
  modified:
    - apps/api/src/mini-app-host.int.test.ts
    - apps/api/src/modules/files/preview-route.ts
    - apps/api/src/modules/identity/private-action.ts
    - apps/api/src/modules/mini-apps/member-route.ts
    - apps/api/src/modules/mini-apps/viewer-assets.test.ts
    - apps/api/src/modules/mini-apps/viewer-assets.ts
    - apps/api/src/modules/mini-apps/viewer-response.ts
    - apps/api/src/modules/mini-apps/viewer-runtime.d.mts
    - apps/api/src/modules/mini-apps/viewer-runtime.mjs
    - apps/desktop/e2e/mini-app.e2e.ts
    - apps/desktop/e2e/support/mini-app.ts
    - apps/desktop/e2e/workspace-auth.e2e.ts
    - apps/desktop/e2e/workspace-session.e2e.ts
    - apps/desktop/scripts/packaged-workspace.mjs
    - apps/desktop/src/main/mini-app-security.test.ts
    - apps/desktop/src/main/preview-origin.test.ts
    - apps/desktop/src/main/preview-origin.ts
    - apps/desktop/src/main/security.ts
    - apps/desktop/src/main/workspace-origin.test.ts
    - apps/desktop/src/main/workspace-origin.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/web/components/mini-apps/mini-app-frame.tsx
    - apps/web/components/mini-apps/mini-app-panel.test.tsx
    - apps/web/components/mini-apps/mini-apps.tsx
    - apps/web/lib/private-actions.ts
    - packages/contracts/src/desktop-operations.ts
key-decisions:
  - "The server signs the installed Files version and rechecks the original member session and current resource before serving its bytes."
  - "The isolated viewer chooses one named parent from the server document. Only the local login document requests the desktop member fragment."
  - "Main accepts a live member, a correlated viewer bootstrap and registered mount operations. The real handle stays in main."
requirements: ["DESK-01"]
requirements-completed: []
actuals:
  tokens: 37109
  tasks: 3
  commits: 0
duration: 56min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 25: Installed file and mini-app viewers

The installed workspace opens authorized HTML in a separate, cookie-free frame, renders PDF pages with bundled resources and exchanges a member port with the approved mini-app viewer.

## Scope and identity

- Started at 15:11:53 UTC on 2026-12-15 in the isolated execution copy of graph-0924, SHA-256 `2db0f3a8d974516f5195d6498102db04d4b55a63d5213311e7e1f73d77aaa28f`.
- Before work the existing selected paths hashed to `4fe4b957f686ece0dc758437b00c2ee5bab147efb68608c5391839cbf701d420`. The manifest contained 4 new paths.
- Final source SHA-256 over 31 sorted relative names, a NUL byte, file bytes and another NUL per name was `a75bc12261c15a054f6980d7d34eefcf94687ffc9b7c9509800fce27344eea58`. The 14 planned paths hashed to `1e729f6526a9a08af31dedde99a8a370d33c791bb8caedcf27ee64791b359d37` and the 17 approved extra paths to `38168968ae326c2eec2941660edd29ccededee0177e075d80525779fc0ed8fc4`. These identities exclude this summary.
- The measured diff was 148435 characters. Actual tokens use the rounded-up character count divided by four. No dependencies, host installation or deployment changes.
- This handoff uses the coordinator's source ledger. The coordinator owns the integrated `pnpm verify`, repository commits and shared planning state. No Git or global state changes here.

## Work completed

1. The installed session discovers the exact API-reviewed Files origin. A mint binds the current member login and file version. The API checks the destination, expiry, active membership, session, resource and shared projection again at delivery. Browser mints retain their web parent policy. Main admits one authorized navigation from the active package's top frame to a direct child and rejects other document destinations, forwarded credentials, redirects and privileged child access.
2. The API constructs the mini-app document from canonical deployment origins and the fixed `ocw-app://workspace` parent. The runtime selects a named destination and transfers the port only for a valid correlation. Installed bootstraps keep member semantics. The Web and optional public destinations remain distinct. The script and style are still hash-pinned.
3. The current member can discover the approved viewer through main, register its exact opening, and use the existing mount, renew, RPC and close operations. Current subscription and owner checks remain in effect. A synthetic author and a separate reviewer use the normal API to publish, grant, edit, replace and withdraw access. The protected runner verifies both visual workflows in a private packaged profile and reports only counts and outcomes.

## Verification

All commands below used one worker for tests and the coordinator's resource slots. Repeats overlap and should not be summed. No required cases were skipped.

- Tracer selection `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/preview-origin.test.ts apps/desktop/src/main/mini-app-security.test.ts apps/desktop/src/shared/ipc.test.ts` passed the original 48 cases in 1.29 s. The expanded transport group failed four new checks, with 88 controls passing in 2.35 s. Loading a direct child initially left the CSP at `frame-src 'none'` (one failure, five passing, 1.23 s). The scoped fixes passed 92/92 in 2.41 s and 6/6 in 1.18 s. The tracer passed 51/51 in 2.14 s and repeated 51/51 in 1.86 s before expansion.
- `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/desktop-preview.int.test.ts` initially returned 403 where a current owner needed 200 (three failures, 14.97 s), then passed 3/3 in 15.58 s and 3/3 in 14.58 s. This exercised expiry, changed content, foreign ownership, shared item withdrawal, sign-out and browser compatibility.
- `pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/modules/mini-apps/viewer-assets.test.ts` passed 2/2 at baseline (923 ms), failed two new target and attribute checks with two controls passing (1.05 s) and passed 4/4 in 1.24 s, repeated in 1.15 s.
- `pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/mini-apps/mini-app-panel.test.tsx` passed 2/2 in 1.32 s, failed one missing desktop fragment check with two controls passing in 1.21 s and passed 3/3 in 1.36 s, repeated in 1.67 s.
- `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/mini-app-host.int.test.ts` passed 4/4 at baseline (10.91 s) and failed one new target check with four controls passing in 11.19 s. A follow-up exposed the existing origin guard's 403 response for custom-scheme headers where the new test had expected 404 (1 failed, 4 passed, 14.81 s). Preserved that guard and verified the exact 403, yielding 5/5 in 13.34 s. The additional real release and Files fixture passed 6/6 in 17.26 s.
- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/preview-origin.test.ts apps/desktop/src/main/mini-app-security.test.ts apps/desktop/src/shared/ipc.test.ts apps/desktop/src/main/workspace-transport.test.ts` failed discovery, frame selection and map subscription checks with 92 passing controls (2.49 s), then passed 95/95 in 2.09 s and 2.25 s. The plan's three-file desktop selection passed 52/52 in 4.38 s. A real loopback probe initially failed with 11 controls passing (1.30 s). All 53 passed in 2.79 s after the test observer accounted for its exact request.
- `pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/files/html-preview.test.tsx apps/web/desktop/resources.test.tsx apps/web/lib/mini-app-channel.test.ts apps/web/lib/mini-app-mount.test.ts` passed 57/57 in 3.03 s, including port lifecycle and mount invalidation.
- `pnpm --filter @ocw/contracts --filter @ocw/api --filter @ocw/desktop --filter @ocw/web --workspace-concurrency=1 run typecheck` initially exposed three diagnostics for the RPC union. An explicit RPC discriminator and parsed call fixed the issue. The four-workspace check passed.
- The expanded unit selection `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts apps/api/src/modules/mini-apps/viewer-assets.test.ts packages/contracts/src/mini-app-` passed 769/769 in 56 files (100.31 s). The verified disposable profile was removed.
- The expanded web selection `pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/files/html-preview.test.tsx apps/web/components/files/pdf-viewer.test.tsx apps/web/desktop/resources.test.tsx apps/web/lib/api.test.ts apps/web/components/mini-apps apps/web/lib/mini-app-` passed 119/119 in 19 files (11.40 s).
- The installed-origin and related browser integration selection `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/desktop-preview.int.test.ts apps/api/src/mini-app-host.int.test.ts apps/api/src/preview-host.int.test.ts apps/api/src/modules/files/preview.int.test.ts apps/api/src/modules/files/delg-sharing-preview.int.test.ts apps/api/src/modules/mini-apps/routes.int.test.ts apps/api/src/modules/mini-apps/public-routes.int.test.ts` passed all 33 collected cases across six files, including both direct suites (65.75 s). The extra sharing-preview suite stopped at collection because the inherited device routes imported the work-session module while it initialized an error class from the device module. The coordinator retained that repair and the combined recheck.
- The pinned offline Semgrep 1.178.0 scan using `.semgrep/rules.yml` reported zero findings and zero errors in 31 files. Scoped Biome checks passed. Both changed JavaScript entry points passed `node --check`.
- `pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/file-sources.test.ts apps/web/components/files/files-page.test.tsx apps/web/components/files/html-preview.test.tsx` passed 51/51 in 4.34 s and repeated in 5.56 s. The owner event invalidates the open Saved file read and replaces a withdrawn view with the unavailable state. The subsequent desktop typecheck passed after the packaged assertion was corrected.
- The standalone check `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-preview.int.test.ts` reproduced the inherited collection issue in 6.00 s with zero collected tests. The coordinator independently reproduced it, restored the dependency boundary for 08-21 and reported 38/38 focused PostgreSQL cases passing on that joined input. The isolated 09-25 snapshot does not contain the coordinator's changes.
- The coordinator ran the plan's shared integration wave with `pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts`. All 84 cases in seven files passed. This wave is separate from the related viewer suite selection.
- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-origin.test.ts` failed one full-fragment guard check with six controls passing in 1.37 s. After the correction the four-file selection including the three direct desktop tests passed 60/60 in 2.09 s. Desktop typechecking and the 31-file offline Semgrep scan passed.
- The expanded unit command was repeated on candidate 4. It passed 770/770 across 56 files in 93.41 s with its disposable profile removed.

### Packaged proof

The coordinator used the pinned offline Node archive and the exclusive package lock for `node apps/desktop/scripts/packaged-workspace.mjs --proof-entry workspace-origin.e2e.ts workspace-auth.e2e.ts workspace-session.e2e.ts workspace-routes.e2e.ts workspace-viewers.e2e.ts mini-app.e2e.ts`. Each candidate had its own fresh directory build with verified source, fixture and target receipts.

- Candidate 1, SHA-256 `bdfbc3c631c2cfd501b02b7fd74eed3cc248ad77cd3fa3bc7bd855b5edfde6a5`, passed the origin proof. The authentication observer then counted a public health read as a foreign request. The suite stopped at stage 7 after both valid upgrades and sign-out.
- Candidate 2, `1899c44cfaf5406b861c98201812f90dc2524e97492ec0e9db6a6d84934f7999`, passed origin, auth, session and routes. The Files proof stopped after two successful frame deliveries when the test tried to reload after removal. The follow-up verifies the unavailable state and the disappearance of the control, the DOM frame and the actual refreshed child.
- Candidate 3, `57c3309f8a6a59353cbf5393eee687466550fdbd78ca922fcf479b625ad3750e`, passed origin, authentication, session, routes and Files. The mini-app setup stopped before the first outgoing child request. A focused guard test reproduced a rejection of the approved navigation's full fragment at the header callback.
- Candidate 4, `a75bc12261c15a054f6980d7d34eefcf94687ffc9b7c9509800fce27344eea58`, passed all six scenarios on an ad hoc local macOS arm64 package with exit 0 at 16:06:32 UTC. Verified package source `a7533e7dd45e5d0f2ab95ddcb8090581e248b2f445f0ba8a1fc2dea944abbf26` and target `66643dc197a8b257426481f03ab5f33aa1ef93e37bb14ce5dd33c78791b11e22`. No raw details or private payloads are part of this handoff.

| Packaged test | Cases passed | Duration |
| --- | --- | --- |
| Origin and offline guards | 1/1 | 3.9 s (rounded) |
| Authentication and socket reconnect | 1/1 | 17,391 ms |
| Authenticated session | 1/1 | 24,414 ms |
| Routes and resources | 1/1 | 23,878 ms |
| HTML refresh, live withdrawal and local PDF | 1/1 | 27,816 ms |
| Mini-app handshake, new release, revoked grant and clean relaunch | 1/1 | 34,997 ms |

The named input set includes the existing read-only generator `e2e/support/pdf-fixtures.ts` (SHA-256 `a65fb5dc6f0e2bfa4b698d682b094b53867586c6b0e48d0d7443fe2706ad55f1`) and `infra/garage/garage.toml` (`691ddc2ccc24e0094d8e72eb56c29290724dc97f1497f9feba69850e4c5d9ca8`). Neither changed. The fixture uses disposable PostgreSQL, Redis, Garage and the mock model provider.

## Deviations from Plan

- [Rule 2] The installed workspace had no owner-bound preview mint or shared preview transport. Added exact operations and existing-person checks in the contracts, identity and web helpers, plus the workspace origin, transport and their tests.
- [Rule 2] The installed panel received no viewer origin. Added typed local discovery, a correlated opening and four narrowly scoped operations in the registered desktop and server routes. Updated client hooks, typed runtime declarations, host integration coverage and the panel tests.
- [Rule 3] Added the two protected selectors, explicit fixture inputs and a shared test-only API seed. Kept the existing development smoke test's independent agent question and same-process tray switch. Its behavior is outside the installed package evidence.
- [Rule 1] A public origin-discovery read was counted as foreign traffic by the existing auth and session proof observers. The shared test-only probe accepts exactly one bodyless GET of the configured loopback API's health resource. Its tests cover alternate paths, methods, hosts, credentials and repeated access. Both proofs still require every previous authenticated check.
- [Rule 1] The prior Files assertion raced the UI's live response to deletion. An updated packaged check requires immediate removal without the user trying to reload a deleted file.
- [Rule 1] Kept the exact approved navigation and its fragment-free network spelling together. The guard checks incoming values against that pair and still rejects a different correlation, a foreign initiator and reuse.

## Threat Flags

| Flag | File | Scope |
| --- | --- | --- |
| threat_flag: local renderer request | `packages/contracts/src/desktop-operations.ts` | The installed client can ask for the current viewer or register a v4 correlation. Neither request supplies a destination or headers. Main resolves the approved origin. |
| threat_flag: realtime access | `apps/desktop/src/main/workspace-transport.ts` | A map subscription requires the current owner's active server-issued mount. The client receives an alias scoped to this login and document. |
| threat_flag: member action | `apps/api/src/modules/mini-apps/member-route.ts` | Existing member routes now accept the exact installed origin for mount, renewal, RPC and close. The cookie owner, current scope, grants, permission and confirmation checks still apply. |

## Qualification and handoff

For 09-26, record the fixed parent and separate viewer authorities in the proposed ADR. A1 remains open. Real device sign-in, renewal, socket reconnect, live replacement and both viewers still require independent qualification on macOS, Windows and Linux. The proof entry's second isolated launch does not demonstrate a hot switch in the ordinary desktop program. This plan leaves DESK-01 open.

## Self-Check: PASSED

All selected files exist, the recorded source digest matches, and the selected diff contains no new stubs or disabled tests.
