---
phase: 10-worksession-core
plan: "05"
subsystem: work-zone
tags: [host-consent, requester, desktop, web, devices]
requires:
  - phase: 10-04
    provides: Authenticated owner review, requester admission and scoped grants for signed hosts
  - phase: 09-37
    provides: Typed desktop project launches and checkout decisions
provides:
  - Private pending launches that resume on the same approved session
  - One-time host decisions and reusable permissions in Devices
  - Typed desktop admission and grant operations for the current viewer
affects: [10-06, 10-08, 10-11]
tech-stack:
  added: []
  patterns:
    - Recover by a tab-scoped operation handle and confirm activation through a fresh authorized read
    - Bind decisions to revisions and host permissions to the current key generation
key-files:
  created:
    - apps/web/components/settings/device-host-consent.tsx
    - apps/web/components/work-zone/new-session/admission.tsx
    - apps/web/lib/work-admission.ts
    - apps/web/lib/work-host-queries.ts
    - e2e/tests/work-zone-host-consent.spec.ts
  modified:
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/web/components/settings/device-sharing.test.tsx
    - apps/web/components/settings/device-sharing.tsx
    - apps/web/components/settings/devices-settings.tsx
    - apps/web/components/work-zone/new-session-dialog.test.ts
    - apps/web/components/work-zone/new-session-dialog.tsx
    - apps/web/desktop/client.tsx
    - apps/web/lib/new-session-start.test.ts
    - apps/web/lib/new-session-start.ts
    - apps/web/lib/queries.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/support/screenshots.ts
    - packages/contracts/src/desktop-operations.ts
key-decisions:
  - Keep the initial instruction and local files out of tab storage. Retry the original intent only on an explicit action.
  - Apply the server deadline to pending requests only. Keep grants independent of sharing and runtime approval.
  - Validate the response status and corresponding resource before normalizing a successful desktop reply.
requirements: [WZ-14, WZ-01]
requirements-completed: []
coverage:
  - id: D1
    description: Never treat a pending launch as an active session. Follow the exact authorized receipt on recovery.
    requirement: WZ-01
    verification:
      - kind: web
        ref: "apps/web/lib/new-session-start.test.ts#202 stays pending until the same session is admitted"
        status: pass
      - kind: unit
        ref: "apps/desktop/src/main/workspace-transport.test.ts#the bound renderer can request, poll, decide, withdraw and manage a scoped grant"
        status: pass
    human_judgment: false
  - id: D2
    description: Let the host decide one request and manage project permissions without exposing the pending instruction.
    requirement: WZ-14
    verification:
      - kind: web
        ref: "apps/web/components/settings/device-sharing.test.tsx#device owner sees one pending project and zero prompt text"
        status: pass
      - kind: e2e
        ref: "e2e/tests/work-zone-host-consent.spec.ts"
        status: pass
    human_judgment: false
actuals:
  tokens: 19613
  tasks: 3
  commits: 0
duration: 25m 38s
completed: "2026-12-15"
status: complete
---

# Phase 10 Plan 05: Requester and host consent Summary

**The requester can return to a pending launch after a reload, withdraw, or open the approved session. The device owner can decide once or grant limited access to a project.**

## Scope and source

Local execution ran from `2026-12-15T21:48:41Z` to `2026-12-15T22:14:19Z`. The 6,984-file parent graph was `c2e9d9eee4bc1749d07894fb6157c8e0603e9386c972c919438ea41d2205d5ae`. The estimate counts 78452 added and removed characters divided by four, rounded up. No new dependency or server endpoint was needed.

SHA-256 covers each sorted relative path, NUL, the tested file bytes and NUL. The summary has a separate checksum.

| Source | Files | SHA-256 |
| --- | ---: | --- |
| All sources | 19 | `2cc7015999f44f23916f6ad699bfd699357f3003b2ed90ddfbea4e0d9aeba846` |
| Planned paths | 11 | `60c7a9c05ad004731c71dfc5b5ca2ec41d973924ea974125fca56e9551005b58` |
| Approved additions | 8 | `71f23dbfb625a44ee245f46a4eb1f6a52ea6be8cbcf20ad60c119b666a17497c` |
| Web and browser inputs | 16 | `5480a4953f4c9834d069bd28abafdd01ebcdf3b514f35332a6d85991df0b9f90` |
| Consent browser scenario alone, file bytes only | 1 | `38f51a8067b9fc901513289858f99c13347a2ff1b3d9f29f1a72b1b85a9811a8` |

## Decisions and deviations

1. **Requester.** A private receipt follows one stable operation across an explicit retry. Only its handle survives a reload, scoped by API origin, organization and person. The first authorized read recovers by operation, then polling and reconnect read by request. A terminal result clears the handle. A fresh activation must include the exact reserved ID with current read access. A pending launch never opens the transcript, invalidates active state or uploads files. Direct starts and checkout handling keep their existing behavior. Locally selected files stay in memory for the composer after promotion and must be selected again after a reload.
2. **Owner.** Settings only displays controls after the current owner's device binding resolves. The bounded request view shows the requester, project, runtime, mode and server deadline. Approval and decline use the observed revision, and refresh follows a conflict. A project or assigned-team permission is limited by runtime, maximum mode and key generation. The 24-hour deadline applies only to a pending request. Device sharing, the mode cap and any runtime tool approval remain separate decisions.
3. **Desktop.** The existing registered-project creation and checkout operations remain in place. Main validates the request method, UUID segments, typed body, source frame, origin, viewer and generation. It checks 202 against a draft and 200 against a permitted active response, and validates request, device, generation and grant scope as applicable before returning the existing IPC success envelope. No new network origin or renderer credential was introduced.
4. **Approved supporting paths.** The new helpers `apps/web/lib/work-admission.ts`, `apps/web/lib/work-host-queries.ts`, `apps/web/components/work-zone/new-session/admission.tsx` and `apps/web/components/settings/device-host-consent.tsx` isolate requester and owner state. `apps/web/lib/queries.ts` and `apps/web/desktop/client.tsx` clear retained handles at the account and workspace boundaries. The desktop registry is in `packages/contracts/src/desktop-operations.ts`. One entry in `e2e/support/screenshots.ts` protects the device review journey. No legacy journey or grant fixture changed.
5. **Test correction.** The first browser attempt reached the authorized session route at both widths after withdrawal, decline and approval. Both stopped at the idle assertion. The synthetic Ask first turn requires a separate decision before a write. The revised case reads the committed session as the requester, checks the reserved ID, author, project, device, runtime, mode and exactly one original prompt, denies the synthetic write through the banner, then requires both the API and the session view to reach idle. This preserved the original route and idle assertions.

## Red and green evidence

Durations below are runner timings. Queue time is excluded from Vitest timings. Repeated runs are independent, without adding repeated counts to the total.

| Check | Initial evidence | Passing evidence |
| --- | --- | --- |
| Requester | Two failed and 136 passed in 5.99 s because a draft was treated as a session. Eight missing recovery cases failed alongside 15 passes in 1.11 s. The missing panel failed the targeted case in 2.91 s, with 52 unrelated tests filtered. | Recovery 23/23 in 0.872 s. Full tracer 147/147 in 6.67 s and 6.60 s before expansion. Final renderer 147/147 in 4.51 s and 5.34 s. |
| Host settings | Four missing host cases failed alongside 20 passes in 2.13 s. | 24/24 in 2.52 s and 2.04 s. |
| Desktop transport | Three failed and 48 passed in 1.48 s. | 51/51 in 1.25 s and 1.42 s. |
| Web identity and desktop client | Existing regressions | 17/17 in 2.40 s. |
| Protected test support | Existing regressions | 53/53 in 2.43 s. |
| Synthetic runtime | Existing approval behavior | 46/46 in 5.37 s. |
| WZ-02 and WZ-07 after requester | One integration worker and one unit worker | 25/25 in 29.36 s, daemon 247/247 in 83.52 s. |
| WZ-02 and WZ-07 after host | Same selections | 25/25 in 26.87 s, daemon 247/247 in 83.05 s. |
| WZ-02 and WZ-07 after desktop | The wave selections include the two original files. | S and A 105/105 across six files in 102.21 s. U and daemon 339/339 across four files in 96.61 s. |
| Browser | Both width profiles initially waited on the separate tool decision. | Desktop 32.725 s, mobile 35.364 s. Three passed including setup, with 331 assertions, zero skips, zero retries and clean teardown. |

The coordinator ran the browser checks on isolated graph `f5f414b8137d6847223f7fc0e6c6f25def1ea7b2fd7728e456097d60069648f1` with the 16 web inputs above. The three desktop and registry files were excluded from this browser run. The web journey covered light and dark appearance, reduced motion, keyboard control, touch targets, 125% zoom, reload, withdrawal, decline, approval from a second window and removal of the stale approval. It exercised an independent permission grant, refresh and revocation before requesting a one-time decision.

The final Vitest selections total 782 passing cases across 23 files, counting repeated selections only once. The first web typecheck rejected an inferred admission-list type. Deriving the type from the contract parser fixed it. Web, contracts, desktop and both browser-spec typechecks passed. Biome reported no errors or warnings across the 19 sources. All 17 informational notices were on unchanged lines. No required assertion was skipped on the passing selections.

## Commands

Local test selection used one worker. The database and typecheck slots were serialized. The coordinator ran the browser journey separately in the protected isolated project.

```bash
pnpm exec vitest run --project web apps/web/lib/new-session-start.test.ts apps/web/components/work-zone/new-session-dialog.test.ts apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project web apps/web/components/settings/device-sharing.test.tsx apps/web/components/settings/devices-settings.test.tsx
pnpm exec vitest run --project unit apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project web apps/web/lib/queries.test.ts apps/web/lib/api.test.ts apps/web/desktop/client.test.tsx
pnpm exec vitest run --project unit e2e/support/screenshots.test.ts e2e/support/work-zone-device.test.ts e2e/support/work-zone-projects.test.ts
pnpm exec vitest run --project unit apps/local-runtime/src/fake/fake-runtime.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.int.test.ts modules/work-session/access.int.test.ts modules/work-session/backstop.int.test.ts modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts
pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/web --workspace-concurrency 1 typecheck
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/lib/work-admission.ts apps/web/lib/new-session-start.ts apps/web/lib/new-session-start.test.ts apps/web/lib/workzone-queries.ts apps/web/lib/queries.ts apps/web/desktop/client.tsx apps/web/components/work-zone/new-session-dialog.tsx apps/web/components/work-zone/new-session-dialog.test.ts apps/web/components/work-zone/new-session/admission.tsx apps/web/components/settings/device-host-consent.tsx apps/web/components/settings/device-sharing.tsx apps/web/components/settings/device-sharing.test.tsx apps/web/components/settings/devices-settings.tsx apps/web/lib/work-host-queries.ts e2e/support/screenshots.ts e2e/tests/work-zone-host-consent.spec.ts apps/desktop/src/main/workspace-transport.ts apps/desktop/src/main/workspace-transport.test.ts packages/contracts/src/desktop-operations.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-host-consent.spec.ts
```

## Remaining gates

WZ-01 and WZ-14 remain open for phase-level verification. These checks do not qualify installed desktop software, real devices, production accounts or external providers. The coordinator retains the combined `pnpm verify` requirement before committing and owns shared planning records. No commits or Git operations were made in this isolated source mirror.

## Self-Check: PASSED

All 19 source files and this summary exist. The sorted source manifest matches the tested inputs. The baseline comparison found 14 modified files and five additions, with no changes to other tracked paths. Inspection of the additions found no unresolved stubs, skipped cases or focused-only tests.
