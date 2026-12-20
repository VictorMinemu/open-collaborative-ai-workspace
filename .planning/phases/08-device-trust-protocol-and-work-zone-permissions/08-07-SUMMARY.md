---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "07"
subsystem: device
tags: [device, work-zone, audience, authorization, postgresql, audit]
requires:
  - phase: "08-04"
    provides: Durable Work Zone lifecycle and Device Link inventory
provides:
  - Active session identifiers, statuses and counts per viewer on the existing devices list
  - Shared audience filtering for session lists and device cards
  - Verification of fresh admin reads, module restrictions and stale device candidates
affects: ["08-11", "08-17", "08-26", "09-02"]
tech-stack:
  added: []
  patterns: [request-scoped permission resolver, batched session projection, live audience filtering]
key-files:
  created:
    - apps/api/src/modules/device/device-views.int.test.ts
    - apps/api/src/modules/work-session/device-sessions.ts
  modified:
    - packages/contracts/src/device.ts
    - apps/api/src/modules/device/routes.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/viewer-fields.int.test.ts
key-decisions:
  - "Keep the projection on GET /devices. Missing fields mean an older or viewer-neutral card. A current card can report a visible count of zero."
  - "Use the session list's live project and audience facts and work_session.read before grouping. Recheck device revocation inside the projection."
  - "Retain the existing detail route and its administrator audit. Device update and revoke decisions remain independent."
requirements-completed: []
coverage:
  - id: D1
    description: Each viewer sees only the readable active identifiers and their count alongside existing runtime information
    requirement: DEV-03
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/device-views.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Project access loss removes device links immediately and admin-only opens are audited independently
    requirement: DEV-03
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/viewer-fields.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-session/visibility.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 9240
  tasks: 2
  commits: 0
duration: 16min
completed: "2026-12-14"
status: complete
---

# Phase 8 Plan 07: Visible sessions on device cards

**The existing device list now shows each viewer the sessions they can open. An unreadable session contributes neither its identifier nor a count.**

## Source and scope

The private local snapshot began at the integrated tree `7c18af89e33f1554273d541225fdecd373d4eaea` with reviewed changes and completed plans 08-01 through 08-05 and 08-08. The five existing inputs had SHA-256 `02e9e39b0f40c4e9eb192397aac65226b6198eeea763db8d573f9cf5ff6b023e`. The seven paths above have SHA-256 `331d3787b060400ceff5be4d213f14865fe8fc284e8c65c7740694ada1331454`. Each digest covers sorted relative filenames followed individually by NUL, file bytes and NUL. The summary and concurrent work are excluded. The seven source versions were frozen before the 09-02 handoff of `service.ts`.

## Behavior

1. `GET /devices` applies `device.read` and computes the caller's existing capabilities and grants. The viewer-only fields are `activeSessions` with strict `id` and `status` entries, and `activeSessionCount` derived from that array. The contract accepts older cards without either field and rejects inconsistent counts. The organization stream carries neither field.
2. The Work Session module owns the projection. Both lists build the same audience facts from `app.work_session_access` and the project's unit path. The device query selects only identifiers, statuses and authorization facts. It uses `ACTIVE_STATES`, checks the device is still live and resolves `work_session.read` before grouping. The five states include parked `host_offline` sessions. Terminal sessions remain in readable history. A measured batch on the app role reads several devices in one query with preloaded resolver facts. Retained MCP sessions also recheck their source dependencies through the existing authorization path.
3. Membership changes, explicit denials and module loss narrow the answer at the next request. Device hygiene stays available when Work Zone itself is disabled. A fresh detail read can fail after a link has been listed. Each successful admin-only detail open emits one `work_session.viewed_as_admin` entry. Merely listing does not emit one. No new route, audience rule, stream or permission was introduced.

## Local verification

All checks ran locally on synthetic fixtures with one worker and disposable PostgreSQL and Redis where needed. Final selections had **zero skipped tests**. Repeated selections overlap. Times are Vitest durations unless specified.

| Check | Result |
| --- | --- |
| Initial device views | 2 failed and 1 passed in 10.45 s. The response lacked the session array and visible count. The organization stream control was green. |
| End-to-end tracer and repeat | 3/3 in 15.00 s and 3/3 in 14.05 s with two tenants, a real authenticated device connection, an active prompt and a second restricted session. |
| Expanded red checks | 8 passed and 1 failed in 15.99 s. The three tracer assertions were retained. The same new batching test exposed both an active projection for an already revoked candidate and a projection with no transaction viewer. |
| Final PostgreSQL | The first combined pass had 60/61 in 65.57 s. After correcting a department fixture, all 61/61 passed in 68.59 s. One combined run covered both plan selections plus delivery batching across six files. It included device views and grants, viewer fields, access, visibility and delivery batching. |
| Controls V and C | Device Settings passed 11/11 in 1.77 s and project paths passed 8/8 in 203 ms. A broader repeat passed 86/86 across contracts and project paths in 961 ms plus 11/11 Settings cases in 1.48 s. |
| TypeScript and static checks | Serial contracts and API typechecks passed in 44 s elapsed on the final candidate. An earlier run had two missing exports in the concurrent device-grant test, resolved when 08-09 added its contracts. Biome checked all seven paths in 54 ms. Offline Semgrep 1.178.0 scanned all seven with zero findings and zero errors. |

## Deviations from Plan

- TypeScript exposed erased Drizzle column types in the first generic projection. The two concrete selectors now supply distinct column sets to a single typed audience helper. The API and contracts check passed after that change.
- The new fixture initially expected a personal session to remain visible to a member of a department where Work Zone was disabled. The resolver applies that deny to the principal as well as to the resource. The revised test requires zero sessions for the member and one unrelated personal session for the outside administrator, with separate fresh detail checks.
- Work stayed in the shared non-Git snapshot. There were no commits, external CI, image builds or shared planning changes.

## Remaining gates

DEV-03 remains open for the Settings interaction and cache invalidation, cross-replica revocation, browser acceptance and combined verification. The coordinator owns `pnpm verify` on the exact combined tree before committing.

## Self-Check: PASSED

The seven source paths match the plan. The tests assert current access, exact counts, wire fields, audit behavior and absence of session details in organization events. No skipped or stubbed implementation remains in these two tasks.
