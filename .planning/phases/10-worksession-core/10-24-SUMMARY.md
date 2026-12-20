---
phase: 10-worksession-core
plan: "24"
status: complete
subsystem: work-zone
tags: [history, transcript, search, permissions, desktop, web]
requires:
  - phase: 10-20
    provides: A shared replay and snapshot projection with checkpoint reconciliation
  - phase: 10-22
    provides: Typed human comments and authenticated Follow operations
provides:
  - Authorized search of current titles, prompt versions and final answers across active and archived sessions
  - A bounded transcript page on either side of a match, including older comments and system actions
  - A keyboard-accessible History dialog and read-only timeline with cancellable pagination
affects: [10-25, 11-01]
tech-stack:
  added: []
  patterns: [tenant-scoped keyset batches, sealed viewer positions, live audience checks, explicit query cancellation]
key-files:
  created:
    - apps/api/src/modules/work-session/history.ts
    - apps/api/src/modules/work-session/history.int.test.ts
    - e2e/tests/work-zone-history.spec.ts
  modified:
    - apps/api/src/modules/search/documents.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/transcript.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/web/components/work-zone/event-stream.tsx
    - apps/web/components/work-zone/session-sidebar.tsx
    - apps/web/components/work-zone/sidebar/work-zone-sidebar.tsx
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - Search committed canonical records on the existing session streams using the live Work Zone resolver.
  - Bind an opaque position to the authenticated reader, tenant and purpose. Revalidate the target revision and access before returning a page.
  - Keep terms, snippets and positions out of navigation and cache keys. Hold a history read only for the current login.
requirements: [WZ-16, WZ-09, WZ-03]
requirements-completed: []
duration: 35min
completed: 2026-12-16
actuals:
  tokens: 23389
  tasks: 3
  commits: 0
---

# Phase 10 Plan 24 · Open an older Work Zone record

A participant can search active and archived sessions, open a match before the initial 1,500-event window and read earlier or later records. A change in access clears the result and cancels pending reads.

## Behavior and trust boundaries

1. `GET /work-sessions/history` applies the existing search rate limit per member and validates the query, page size and position. The server walks tenant session IDs in batches of 50, checks the current reader through the session service and permission resolver, then searches only those streams. It matches current titles, non-cancelled current prompt versions and the last final per attempt and message. It projects every match through the transcript reader, skips malformed legacy records and rechecks grants and row identity before returning a snippet of up to 240 characters. Search text stays out of the application log and audit. Global search retains its existing Work Zone exclusion.
2. `GET /work-sessions/:id/transcript` opens a search position inclusively, then pages exclusively in ascending display order. A sealed position binds the session, reader, organization, stream cutoff and target revision. Search positions also bind the query and search cutoff. Committed finals retire matching interim checkpoints. The same projection as replay masks sensitive event fields. Human comments omit operation and mention details. Both endpoints re-evaluate the audience, retained MCP sources and private-folder restrictions. Administrator-only reads issue one audit event per returned session. Responses are private and non-cacheable.
3. The desktop operation table admits only bounded GETs to the two new resources. The transport checks the current authenticated workspace, generation and main frame on both sides of the request and validates the reply. Follow, Unfollow and checkpoint pagination remain available. The existing Work Zone header adds a separate History control beside New session. The existing sidebar filter remains intact. Opening a match navigates by session ID. Earlier and later pages must preserve the original cut and strict sequence order. The read-only timeline focuses the selected record and allows a return to live work.

## Test-first evidence

Elapsed seconds include local admission waits. Counts overlap. Filters below selected named regressions. All full passing suites had zero skipped cases.

| Scope | First evidence | Passing evidence |
| --- | --- | --- |
| Search tracer | `tracer-red` failed all 3 in 12.80 s before registration. `global-control` passed 1 with 5 filtered in 11.07 s. | `tracer-green` passed 9 in 24.60 s. The same 9 passed at `tracer-gate` in 20.87 s before expansion. |
| Transcript | `t2-red` failed 4 and passed 3 in 16.73 s before the transcript route existed. | `t2-batched` passed 17 in 118.23 s with checkpoint and retained-source replay. The final 18 passed in 59.97 s. |
| Invalid records | `malformed-red` failed 1 with 7 filtered in 54.83 s. A legacy record outside the event contract produced a hit. | `history-bounded` passed all 14 history and global-search cases in 25.84 s. Invalid records no longer fill a visible slot or truncate an earlier page. |
| Packaged transport | `desktop-red` failed 1 with 60 filtered in 1.49 s. The first implementation passed 61 and failed 1 in 3.09 s on a workspace change. | `desktop-green2` passed 62 in 1.97 s. The final 62 passed in 2.53 s including the separate checkpoint query contract. |
| Web queries | `web-red` failed 3 with 87 filtered in 1.35 s before the query helpers existed. | `web-green` passed 118 in 7.19 s. `web-full` passed 140 in 17.08 s with live-session replay. The final 186 passed in 7.35 s including the session view and live delivery. |
| Signed local browsers | Coordinator run 138 reached the missing History trigger after seeding on desktop and mobile. Both failed at line 18 in 53.516 s and 57.447 s. The run took 115.108 s including setup. | Coordinator run 141 passed all 3 cases including setup with 270 assertions. Desktop took 42.555 s and mobile took 35.888 s. The run took 83.574 s overall. Both widths verified keyboard focus, an empty search, an archived match, ordered earlier events and withdrawal during a held response, followed by a new login. |

## Commands and controls

Runs used synthetic local principals, signed device peers, disposable PostgreSQL and Redis, one integration worker and the existing compiler and database admission locks. The browser coordinator used the private isolated runner with traces, video and screenshots disabled.

```sh
W=apps/api/src/modules/work-session
V=apps/web/components/work-zone
C=packages/contracts/src
L=apps/local-runtime/src
pnpm exec vitest run --project integration --maxWorkers 1 "$W/history.int.test.ts" apps/api/src/modules/search/documents.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{history,checkpoint,mcp-replay}.int.test.ts
pnpm exec vitest run --project unit apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$C/desktop-operations.test.ts" apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project web apps/web/lib/workzone-queries.test.ts "$V/event-stream.test.ts"
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/workzone-queries.test.ts "$V"/{event-stream,session-view}.test.ts apps/web/lib/{use-live-session,use-work-live}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit "$L/daemon.test.ts"
pnpm exec vitest run --project unit "$C"/{work-session,work-steer}.test.ts "$L/git.test.ts"
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{access,backstop,viewer-fields}.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/realtime-presence.int.test.ts "$W"/{delivery-batching,mcp-replay,folder-reconnect}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{rename,settle,scratch}.int.test.ts apps/api/src/schema-guard.int.test.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-history.spec.ts
```

| Receipt | Passing cases | Elapsed seconds |
| --- | --- | --- |
| `t1-serialization`, `t2-serialization`, `t3-serialization` | 26 each | 23.89, 145.60, 33.86 |
| `t1-daemon`, `t2-daemon`, `t3-daemon` | 267 each | 82.63, 87.44, 111.30 |
| U contracts and local Git | 96 | 25.28 |
| A audience and authorization | 54 | 69.37 |
| R delivery and reconnection | 16 | 67.64 |
| H history and schema | 31 | 77.22 |
| `pnpm exec tsc --noEmit -p <package>/tsconfig.json` | API, desktop, contracts, web and E2E | 43.59, 3.00, 2.78, 192.86, 3.46 |
| `pnpm exec biome check` | All 15 listed sources | 0.46 |

## Deviations and corrections

- **Rule 1** The long transcript timed out at 45 seconds on two attempts. Each run passed 16 and failed 1. They took 180.83 and 196.49 seconds. Batching the fixture's 1,501 equal-time events alone did not resolve the delay. Reading the stream once per canonical selection and materializing the scoped prompt set fixed it with the original timeout. The first API typecheck exposed a mismatched optional folder field. Reusing the service's existing source types fixed both diagnostics.
- **Rule 2** Two additional approved files were needed. The shared desktop operation table owns the allowlist. The nested sidebar owns the visible action slot on desktop and mobile. The test for invalid historical envelopes also covers pagination across rejected rows.
- **Rule 2** The packaged transport now requires the active checked workspace both before and after these reads. A generation change drops a late reply.
- **Rule 3** Coordinator run 140 reused a stale web build because the projection had retained the previous file timestamps. The corrected browser runner rebuilt against source contents. Run 140 is excluded as evidence for this source.
- Biome reported 14 informational template-literal suggestions. One belongs to the synthetic filename in the new global-search test. Thirteen concern pre-existing desktop lines. There were no warnings or errors.

## Source identity

The source set is the 15 relative paths above on `graph-1022pre`. The SHA-256 covers each sorted path, a zero byte, its bytes and another zero byte, excluding this summary. The token estimate is the ceiling of the unified source diff character count divided by four.

- Source SHA-256 `75557553d2f3a3595fc42a92418011277d8e29ff7a0004bcb75e2e99b752431c`
- Per-file manifest SHA-256 `0b56b9eb5bd12caba771431d1daca42fcd2e90399be1f303c9b4a1b1a6f3f9c6`
- Private index of 37 checks SHA-256 `2fc53203af6d6e0c3a3a9fd90576add6d518f8e947ba579bc398509c8aae459f`
- Browser spec SHA-256 `c4d8fc415e3568887b81e0908c77e275f7fed22d5bbd2d35ee1612ccf90b7a82`
- Browser run 141 joined source SHA-256 `7448af3492833f65eaff9762a19cc9f88555ba66cb6c661540eeb93edc8b24b6`
- Browser build SHA-256 `9ad444b6f337da5fa85de8539d06ce651b8a8984e0d7567200b11c40d3c62df6`
- Browser receipt SHA-256 `e06adaa4a2b95b8ff6a2534bda3940d1193b143b4a2af22c4c373823a57675d4`

## Remaining checks

The coordinator owns the joined source graph, subsequent retention and archive-policy integration, `pnpm verify` before any commit, planning updates and commits. This projection contains no Git metadata. Local browser and transport tests do not establish native packaged acceptance, a release build, remote CI or provider behavior.

## Self-Check: PASSED

Verified the changed paths and source digest, private result hashes, required gates and source scope. No pending stubs in the added implementation.
