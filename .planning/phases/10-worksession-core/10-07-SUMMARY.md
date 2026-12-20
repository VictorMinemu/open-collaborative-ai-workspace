---
phase: 10-worksession-core
plan: "07"
subsystem: work-zone
tags: [permissions, participants, audit, realtime, web]
requires:
  - phase: 10-05
    provides: Approved launch, requester and host identity on signed devices
  - phase: 10-06
    provides: Participant revisions and live effective permissions
provides:
  - Manager-issued exact grants and checks for four participant templates across fifteen actions
  - A separate audit transaction and one private notice for the affected reader
  - Immediate rights refresh on both active and dormant Work Zone views
affects: [10-08, 10-11]
tech-stack:
  added: []
  patterns:
    - Correlate a private refusal and the existing HTTP form error by one server-generated identifier
    - Refresh retained sessions before buffered updates and discard inactive viewer decisions
key-files:
  created:
    - apps/api/src/modules/work-session/denials.int.test.ts
    - apps/web/lib/work-session-rights.ts
    - docs/adr/0086-work-session-participant-grains.md
    - e2e/tests/work-zone-rights.spec.ts
  modified:
    - apps/api/src/app.ts
    - apps/api/src/modules/organization/permissions/service.ts
    - apps/api/src/modules/realtime/gateway.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/permission-templates.int.test.ts
    - apps/api/src/testing-work-session-core.ts
    - apps/api/src/workzone.int.test.ts
    - apps/web/components/work-zone/composer.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/lib/api.test.ts
    - apps/web/lib/api.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/use-work-live.test.ts
    - apps/web/lib/use-work-live.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/support/screenshots.ts
    - packages/contracts/src/realtime.ts
key-decisions:
  - Keep all sixty template checks independent of explicit grants. Full control does not issue grants or transfer ownership.
  - Keep authentication session and Work Session identifiers separate in the authorization audit.
  - Expose no receipt on hidden responses. Only an actor who can still read the session may receive the notification.
  - Retain a mounted draft when actions change and stop displaying session data after loss of read access.
requirements: [WZ-03]
requirements-completed: []
coverage:
  - id: D1
    requirement: WZ-03
    description: Compare independent permissions and each template ceiling with project grants issued through the manager route.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/permission-templates.int.test.ts#a wildcard never unlocks a new action"
        status: pass
    human_judgment: false
  - id: D2
    requirement: WZ-03
    description: Audit a refused operation after rollback and deliver a private notification only to its current reader.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/denials.int.test.ts#one private denial survives rollback and a hidden session stays silent"
        status: pass
    human_judgment: false
  - id: D3
    requirement: WZ-03
    description: Invalidate prior controls and show one explanation per affected view without exposing the action to peers.
    verification:
      - kind: web
        ref: "apps/web/lib/use-work-live.test.ts#only the requester sees permission denied once"
        status: pass
      - kind: e2e
        ref: "e2e/tests/work-zone-rights.spec.ts#only the requester sees permission denied once"
        status: pass
    human_judgment: false
actuals:
  tokens: 15707
  tasks: 3
  commits: 0
duration: 29m 4s
completed: "2026-12-15"
status: complete
---

# Phase 10 Plan 07: Work Session participant permissions Summary

**A manager can grant specific actions. A participant whose rights change keeps an unsent draft, sees one explanation for a refused action and loses the view when read access ends.**

## Source and scope

Local execution ran from `2026-12-15T22:39:32Z` to `2026-12-15T23:08:36Z`. The parent graph contained 7,000 inputs with SHA-256 `5d09c8bdd980325a795f2e45831cddb1ccc8d6c98c3060155ab2f0f22951f190`. The 22 source paths above include 18 edits and four additions. The actuals estimate uses 62,828 added and removed characters divided by four, rounded up. No dependencies, migrations or endpoints were added.

Each SHA-256 below covers sorted relative paths, each followed by NUL, file bytes and NUL. The summary is separate.

| Input | Paths | SHA-256 |
| --- | ---: | --- |
| Final source | 22 | `8c29a46c1b0043738ff6174602e47298e65433dfd820c5ec6de0ba152f68319d` |
| Planned files | 14 | `9a75906a71db589cea17bd85dcc5652f16a560541ac4f4a6a61250d753ab06e5` |
| Approved additions | 8 | `69c2e73869052e51f826ff8d4533044c9341acfc2f483857ccb6ac485f4b0a66` |
| Browser spec | 1 | `90950485b1577ad20a35172328878f818651c2de5d84b65f53debe7c4e254491` |

## Implementation

1. The signed project fixture exercises actual member and agent grants through `POST /api/v1/permission-rules`, removes each named action independently and checks the prerequisites on a real participant assignment. It also checks live membership and exact file provenance, unchanged behavior without a template, both principals of a sponsored action and foreign-tenant refusal. [ADR-0086](../../../docs/adr/0086-work-session-participant-grains.md) proposes the narrow supersession and describes how to grant each new action.
2. The API sends typed and thrown authorization refusals to the Work Session module after the request transaction ends. It records a distinct `authz.denied` audit with the acting user, tenant, device, resource, result, time and separate authentication session. Only a fresh read decision permits a private ephemeral `permission.denied`. Hidden resources keep the ordinary missing response. Retained subscribers receive the private `work_session.access_changed` identifier before held session data resumes.
3. The shared renderer correlates the private frame with the HTTP failure in either order, using only bounded receipt IDs and outstanding writes. A different tab of the same reader receives one accessible fixed explanation. The browser cancels outdated reads, removes dependent decisions, clears closed views and refreshes the active view. The composer keeps its draft and enforces the prompt decision for Send and Enter. Slash commands retain their existing server checks.

## Verification

All completed successful selections below had zero skipped cases. Times are measured suite durations and exclude scheduler waits. Replays overlap and must not be added to claim unique coverage. Synthetic identities, signed local peers and disposable PostgreSQL and Redis were used. Only the coordinator launched the browser stack.

| Selection | First failing evidence | Passing evidence |
| --- | --- | --- |
| Exact grants and template ceilings | Agent positive grant failed with 400 against the expected 200. One failed and 12 passed in 21.64 s. | Final tracer 31/31 in 28.56 s. Its repeat with WZ-02 passed 56/56 in 46.70 s. |
| Denial after rollback and access refresh | Three failed in 23.21 s, covering missing audit and notification behavior. | 3/3 in 14.37 s. With authorization, reauthorization, participants and WZ-02, 72/72 in 73.29 s. |
| Private renderer notice | Six failed and 107 passed in 2.80 s. A subsequent run exposed duplicate cancellation and a reused test response. | 113/113 in 3.16 s after correcting the duplicate and isolating the replacement read. |
| Draft and submit guards | Two failed and 113 passed in 2.91 s. | 115/115 in 2.77 s. |
| Dormant state and viewer-neutral update | Two failed and 115 passed in 3.09 s. | 117/117 in 3.11 s. The adjacent session, prompt, queue and steer selection passed 79/79 in 6.03 s. |
| S and A plus both new suites | Initial matrix selection before restoring existing cases | 110/110 in 126.55 s. The restored matrix was then checked twice above. |
| WZ-07 after the three slices | No daemon failures | 247/247 in 80.58 s, 247/247 in 78.54 s and U with daemon 339/339 in 93.52 s. Final repeat 247/247 in 83.36 s. |
| Static checks | No new diagnostics | Biome checked 21 TypeScript files. Contracts, API, web and E2E type checks passed on the final source. |

### Browser acceptance

The coordinator ran the new two-person scenario with the protected reporter, no traces, screenshots or video. The manager changed the member's template while a real submission was pending. The requester and a background tab each saw a single notification, the other participant received none, and a reload did not replay it. Removing read access closed both member views and a fresh read returned the expected missing response.

- Initial sealed browser input `fa469062aad9ab3b235cafee7e290a391bb517c1807f874a9a83fe871fa11252` passed setup and both widths with 125 assertions, zero retries and zero skips in 28.735 s.
- Final browser input `67eeaa264dd8ca41db3a81d241c74aebf28940ed43fbc5c80a5aa54798050743` matched all 7,005 hashes before and after execution. Setup and both widths passed 3/3 with 125 assertions and zero retries in 27.790 s. Desktop took 12.290 s and mobile took 11.599 s. The numeric report SHA-256 was `b7b5bae0a071f57277dd23ca98ebe2ca49f42e45a303172b34f924fa9e3e0b18` and the build stamp was `ef8fd10b86fbc638f7e01e42d8df50133ec4f079d0fee1ea8cad7155236ea914`.

### Commands

Each PostgreSQL selection ran with one worker in the local database slot. Heavy unit and type checks used a separate serialized slot.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/organization/rules.int.test.ts apps/api/src/modules/work-session/permission-templates.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/denials.int.test.ts apps/api/src/authz.int.test.ts apps/api/src/realtime-reauth.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/participants.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/access.int.test.ts apps/api/src/modules/work-session/backstop.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts apps/api/src/modules/work-session/denials.int.test.ts apps/api/src/modules/work-session/permission-templates.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/organization/rules.int.test.ts apps/api/src/modules/work-session/permission-templates.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-work-live.test.ts apps/web/lib/workzone-queries.test.ts apps/web/lib/api.test.ts apps/web/lib/use-live-session.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/prompt-state.test.ts apps/web/components/work-zone/queued-bubbles.test.tsx apps/web/components/work-zone/steer.test.ts
pnpm --filter @ocw/contracts --filter @ocw/api --filter @ocw/web --workspace-concurrency 1 typecheck && pnpm typecheck:e2e
pnpm exec biome check --max-diagnostics=500 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/permission-templates.int.test.ts apps/api/src/testing-work-session-core.ts apps/api/src/app.ts apps/api/src/modules/work-session/index.ts apps/api/src/modules/organization/permissions/service.ts packages/contracts/src/realtime.ts apps/api/src/modules/work-session/denials.int.test.ts apps/api/src/modules/realtime/gateway.ts apps/web/lib/use-work-live.ts apps/web/lib/use-work-live.test.ts apps/web/lib/workzone-queries.ts apps/web/components/work-zone/session-view.tsx e2e/tests/work-zone-rights.spec.ts apps/web/lib/api.ts apps/web/lib/api.test.ts apps/web/lib/work-session-rights.ts apps/web/lib/use-live-session.ts e2e/support/screenshots.ts apps/web/components/work-zone/composer.tsx apps/web/lib/workzone-queries.test.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-rights.spec.ts
```

## Deviations from plan

- **Rule 1.** The first matrix draft replaced the original fixture at the same path. Source comparison caught the omission. All 17 earlier case bodies were restored byte-for-byte, their positive grant setup now uses the manager route and the new cases share the stack on a second signed project. The preliminary 14/14 and 39/39 runs alone do not establish final coverage.
- **Rule 2.** The realtime gateway owns held delivery. The live session hook, API helper, scoped receipt helper and composer own revocation, form feedback and submission. These approved additions allow the renderer to drop stale decisions without changing unrelated form errors. The two additional web test paths cover response handling and dormant state. The screenshot exclusion list now covers the protected scenario.
- **Rule 1.** A viewer-neutral snapshot omitted the prior viewer's explicit limits. The merge now retains those limits. The Changes panel applies the current detail decision before mounting a viewer, and closed sessions lose their cached detail on the member's own update.

## Handoff

The coordinator owns the combined `pnpm verify` gate, Git and shared planning records. This non-Git source handoff has no local commits. WZ-03 remains subject to phase verification and the proposed ADR remains open for review. The local browser evidence covers both emulated widths. Installed desktop, native mobile and manual device qualification remain separate.

## Self-Check: PASSED

All 22 source checksums matched the sealed manifest and the parent comparison found no changes outside the approved paths. The changed lines contain no pending stubs or skipped tests.
