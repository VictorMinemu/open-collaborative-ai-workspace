---
phase: 10-worksession-core
plan: "23"
status: complete
subsystem: work-zone
tags: [presence, realtime, redis, react, follow]
requires:
  - phase: 10-22
    provides: Per-reader follow status, delivery policy and private access refreshes
provides:
  - Authenticated activity projection for foreground sessions
  - Connection expiry and generation-aware reconciliation across tabs
  - Accessible Work Zone activity labels and viewer-bound follow controls
affects: [10-24, 10-25]
tech-stack:
  added: []
  patterns: [tenant-scoped activity projections, bounded input leases, per-socket generations]
key-files:
  created:
    - e2e/tests/work-zone-presence.spec.ts
  modified:
    - apps/api/src/modules/realtime/gateway.ts
    - apps/api/src/modules/realtime/presence.ts
    - apps/api/src/modules/realtime/service.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/realtime-presence.int.test.ts
    - apps/web/components/presence/presence-stack.tsx
    - apps/web/components/work-zone/composer.tsx
    - apps/web/components/work-zone/session-view.test.ts
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/lib/use-work-live.ts
    - packages/contracts/src/realtime.ts
    - packages/realtime-client/src/client.test.ts
    - packages/realtime-client/src/client.ts
    - packages/realtime-client/src/presence.test.ts
    - packages/realtime-client/src/presence.ts
key-decisions:
  - Only the active human turn and effective prompt right establish control.
  - The server checks session access, permissions and durable follows when deriving visible activity.
  - The header uses the current authenticated session read after a write, including ambiguous outcomes.
requirements: [WZ-11, WZ-12, WZ-03]
requirements-completed: []
duration: 30min
completed: 2026-12-16
actuals:
  tokens: 23741
  tasks: 3
  commits: 0
---

# Phase 10 Plan 23 · Work Zone presence and follow controls

A session header shows one entry per live teammate. Readers can follow or unfollow while the execution host is offline. Switching tabs, losing a socket or losing a permission removes the corresponding activity.

## Accomplishments

1. The Work Zone resolver rechecks the subject with `withTenant`, session facts and the existing permission resolver. Controlling comes from the active, running human turn and current prompt admission. Typing needs prompt capability. Viewing diff needs diff access. Only `following()` supplies Following. Away takes precedence over any activity on that connection. A passive reader stays Active. Conflicting controller decisions during a handoff suppress attribution until a consistent read.
2. Work activity accepts a strict four-state client signal on an authorized foreground session. The gateway verifies the active login and topic, rechecks the reader and subjects on snapshots, and treats Redis notifications as reasons to read current state. No prompt, name or diff is published. The history and generic ephemeral writers reject this signal. Redis keys separate organizations and sessions. Each connection can expire independently. The client merges authorized connections by stable user ID in the order Controlling, Viewing diff, Typing, Following, Active and Away. It drops stale generations and clears presence on topic removal, socket replacement and account reset.
3. The shared header calls bodyless `PUT` and `DELETE` on the existing follow operation. The mutation binds the organization, user, sign-in and session. The observer uses the current detail after refresh, reports a conflict on mismatches and ignores abandoned receipts. Private access changes and reconnects refresh that detail. The composer reports only input activity. The Changes panel must be visible with a successful permitted read. The existing avatar stack now uses the same English or Spanish status for the tooltip, accessible dot and avatar title. The narrow layout keeps the actions and the title on separate rows.

## Test-first evidence

All timings are elapsed seconds including any local slot wait. Counts overlap between runs. Filters excluded only unrelated tests during focused checks. Full passing runs had zero skipped cases.

| Check | First failure | Passing result |
| --- | --- | --- |
| Signed active turn and foreground typing | `red-tracer` failed 1 with 9 filtered in 18.95. No controller was attributed. | `tracer` and `repeat` each passed all 30 presence and reauthorization cases in 33.81 and 34.50 before expansion. |
| Client aggregation and account reset | `red-client` failed 3 with 45 filtered in 1.64. | `green-client` passed 48 in 1.56. `presence-unit` passed 7 in 0.41. |
| Two tabs, expiry and revocation | `red-tabs` failed 1 with 10 filtered in 14.48. The first snapshot lacked a generation. | `tabs-focused` passed 1 with 10 filtered in 14.55. `tabs` passed 31 in 45.79. |
| Follow races, labels, composer activity | `red-web` failed 3 with 46 filtered in 4.15. | `green-web-initial` and `green-web` passed 49 in 5.91 and 4.77. |
| Typing lease during a private access refresh | `red-lease` failed 1 with 10 filtered in 20.44. The refresh renewed typing. | `lease` passed 1 with 10 filtered in 36.79. The server preserves the original six-second deadline through a refresh. |
| Foreground handshake and chat compatibility | `red-transport` failed 2 and passed 48 in 2.74. | `transport` passed all 50 client cases in 1.93. `final-presence` passed all 8 reducer and frame cases in 2.13. |

## Regression checks

| Selection | Passed | Seconds |
| --- | --- | --- |
| `wz-slice1`, `wz-slice2`, `wz-slice3` | 26 each | 27.28, 25.93, 43.98 |
| `daemon-slice1`, `daemon-slice2`, `daemon-slice3` | 267 each | 83.63, 84.23, 92.81 |
| A · `access` with backstop and viewer fields | 34 | 44.55 |
| R · `replay` with batching, MCP and folder reconnect | 7 | 39.49 |
| A and R · `final-pair-ping` presence and reauthorization | 31 | 59.59 |
| `follow` subscription regression | 4 | 15.60 |
| U · `final-unit` work sessions, steering and Git | 96 | 15.10 |
| `final-contracts` shared contracts | 65 | 2.54 |
| `final-web` session view and work live | 49 | 5.86 |
| R · `final-live` live session and Work Zone queries | 109 | 6.58 |
| `final-biome` all 16 sources | 16 files | 0.56 |
| `final-types-*` realtime client, contracts, web, E2E and API | 5 projects | 8.70, 3.32, 12.11, 7.52, 199.15 |

## Browser evidence

The coordinator ran one scenario in desktop and mobile projects with two independent synthetic users, a second tab, a local signed device and no screenshot, trace or video capture. On the clean 10-22 application with the new test, both projects reached idle and failed at the expected missing Follow control (line 128). The red run took 66.312 seconds including setup, 31.223 seconds for desktop and 31.097 seconds for mobile. Cleanup succeeded.

The combined browser build passed both projects and setup, with 389 assertions in 109.92 seconds. Coverage included keyboard follow changes, refresh in both tabs, titles and accessible labels for the five states, light and dark modes, reduced motion, 100% and 125% root text, control dimensions, no header overflow, blur, synthetic visibility changes, disconnect and reconnect, a signed running turn, retained read, host loss and reader removal.

- Tested browser source SHA-256 `41af572293df9246ffd2ed8ce4efa2c379f50ebaf5fc89abe90e392c986bd254`
- Build receipt SHA-256 `bc3ce5ef7c64836b44d5f3f6a4d6afffa6415da6d5a404d9a48f825a3f05a9c5`
- Spec SHA-256 `6d02e23d6da3e734368f7c6de6f6c820b9ec6a2af20958a131deef443510c25e`
- Owned source SHA-256 before the integration fixture adjustment `44bf5d53bf3e262c6d52d23894b1ab42e349b09e76a55502993c87abf7e26b34`

## Reproduction

Run the file selections below at the workspace root, one integration group at a time under the local database lock. The typecheck lock applies to each project. The browser command uses the coordinator's isolated signed-peer runner. These commands omit machine-specific admission wrappers.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/realtime-presence.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{access,backstop,viewer-fields}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{delivery-batching,mcp-replay,folder-reconnect}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/follow.int.test.ts
pnpm exec vitest run --project unit packages/realtime-client/src
pnpm exec vitest run --project unit packages/realtime-client/src/presence.test.ts
pnpm exec vitest run --project unit packages/contracts/src/{work-session,work-steer}.test.ts apps/local-runtime/src/git.test.ts
pnpm exec vitest run --project unit packages/contracts/src/contracts.test.ts
pnpm exec vitest run --project web apps/web/components/work-zone/session-view.test.ts apps/web/lib/use-work-live.test.ts
pnpm exec vitest run --project web apps/web/lib/use-live-session.test.ts apps/web/lib/workzone-queries.test.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-presence.spec.ts
pnpm exec tsc --noEmit -p packages/realtime-client/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/realtime/{gateway,presence,service}.ts \
  apps/api/src/modules/work-session/index.ts apps/api/src/realtime-presence.int.test.ts \
  apps/web/components/presence/presence-stack.tsx apps/web/components/work-zone/{composer,session-view}.tsx \
  apps/web/components/work-zone/session-view.test.ts apps/web/lib/use-work-live.ts \
  e2e/tests/work-zone-presence.spec.ts packages/contracts/src/realtime.ts \
  packages/realtime-client/src/{client,client.test,presence,presence.test}.ts
```

## Deviations and corrections

- The first final pairing of the two realtime suites passed 30 and failed 1 in 75.18 seconds. The non-pong fixture timed out before receiving its initial snapshot while concurrent builds ran. An unchanged serial rerun passed 31 in 86.99 seconds. The coordinator approved six added lines only in the integration fixture. A temporary ping listener now answers until the joining client receives its snapshot and the observer sees it online. The fixture removes the listener before asserting silent loss. Heartbeat, TTL, client transport, browser sources and thresholds are unchanged. The test-only Biome check passed in 0.31 seconds.
- The coordinator approved three additional paths. The shared presence stack needed consistent tooltip text, accessible status and avatar titles. The realtime client and its direct tests needed generation cleanup and foreground acknowledgement checks. Chat retains extension stripping and the original labels.
- The API test's comparison between a UUID-specific array and a wire string caused TS2345 in `types-api` after 47.17 seconds. Explicit ID comparisons fixed it. `types-api-fix` and `types-api-lease` passed in 41.99 and 49.19 seconds. The initial E2E, realtime client and web checks passed in 3.35, 1.58 and 8.88 seconds.
- Checks used synthetic principals, signed peers and disposable local services. No new endpoint, database schema, permission, audit category or external dependency was added. Existing follow writes retain their own audit. Transient activity stays out of the durable event log.

## Source identity and limits

The source projection started at `graph-1022pre` with the coordinator’s frozen 10-22 sources. The 10-22 summary was absent from this projection. The frontmatter lists all 16 changed paths. The source digest covers sorted relative paths followed by NUL, file bytes and NUL. It excludes this summary. The token estimate uses unified diff characters divided by four, rounded up.

- Source SHA-256 `4891333059da2996bb78926f483f9c0ce634a64880c192ac5bba7173c00a9fe0`
- Per-file manifest SHA-256 `095aa2dcedf80f9ff772db1e88276648d4352c41004992ba854aa508236fbb7a`
- Private check index SHA-256 `2209d21a1fd9e662fab367c2e5b7c27692c4f5a0be41854dd419b38702b8ff4e` covering 46 entries

This private projection has no Git metadata. The five typechecks cover the browser-tested revision. The coordinator will repeat the API typecheck for the six test-only lines and owns the combined-tree `pnpm verify` gate before any commits and all shared planning or acceptance changes. Browser and synthetic device tests do not establish native desktop or physical-device acceptance. No external CI, live user accounts or provider endpoints were used.

## Self-Check: PASSED

Verified all 16 file hashes, the sorted aggregate digest, every private log against the 46 check receipts, and the exact six-line delta from the browser-tested source. The changed lines contain no disabled tests or unfinished implementations.
