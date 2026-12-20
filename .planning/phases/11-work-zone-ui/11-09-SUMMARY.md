---
phase: 11-work-zone-ui
plan: "09"
status: complete
subsystem: work-zone
tags: [file-lookup, device-link, api, desktop, authorization]
requires:
  - phase: 11-03
    provides: "Negotiated session file queries and live checkout identity"
  - phase: 11-04
    provides: "Session detail and usage projection on the shared route"
provides:
  - "Transient file search and exact selection validation for the current signed checkout"
  - "One constrained desktop operation and a signed test peer with controlled replies"
affects: [work-session, local-runtime, desktop, file-references]
tech-stack:
  added: []
  patterns: [Correlated transient replies, fresh file authorization, encrypted selection handles]
key-files:
  created:
    - apps/api/src/modules/device/session-files.int.test.ts
    - apps/api/src/modules/device/session-files.ts
    - apps/api/src/modules/work-session/host-files.int.test.ts
    - apps/api/src/modules/work-session/host-files.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/work-session/file-authority.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/support/work-zone-device.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - "Accept a matching authenticated file response independently of the ordered event callback."
  - "Check the viewer and active checkout on both sides of the wait. Decide prompt references separately."
requirements: [WZUI-06, WZUI-08, DESK-07]
requirements-completed: []
duration: 37min
completed: 2026-12-16
actuals:
  tokens: 30831
  tasks: 3
  commits: 0
---

# Phase 11 Plan 09 · Look up files on the current signed checkout

**An eligible viewer can search relative names and revalidate one expiring selection through the same operation on web and desktop.**

## Behavior and trust boundaries

- A signed start or confirmed resume binds a generation to the live checkout. Reopening by itself grants no new evidence. Renewed proof must match the original registration and the current issued start. Historical checkout evidence stays intact. Shared events omit the generation.
- The device hub correlates each bounded lookup with the requester, session, host, connection and lease. Only an authenticated reply matching a pending request can finish outside the ordered event callback. Late, duplicated or retired replies cannot satisfy another waiter. The deadline includes setup. Resume, command acknowledgement and drain keep their existing order.
- `POST /api/v1/work-sessions/:id/files/lookup` accepts a bounded search or exact validation. It requires an authenticated user, limits reads and caps the request at 8 KiB. The service rechecks the audience, project, `FILES_VIEW` and current generation before and after waiting, with the transaction released during the host call. It returns relative names, encrypted handles, expiration and truncation status. File contents and a persistent inventory are outside this operation.
- The private detail and lookup responses use `private, no-store` when returning file access. Lookup and prompt-reference rights remain separate. The desktop allowlist accepts only this method, session and body shape. `resolveHostFileSelection` lets later callers revalidate a handle and require prompt rights.

## Test-first evidence

1. **Signed lookup.** Missing welcome negotiation failed two of seven cases in 36.58s. The first fix passed 7/7 in 32.66s. A delayed subscription then failed 1/3 in 26.34s. Moving the deadline ahead of setup restored 8/8 in 40.31s and 41.32s. Runtime inventory passed 9/9 in 2.30s and 1.89s. A held reply with the first replacement notice dropped passed 8/8 in 42.10s. A focused reopen test failed in 28.43s because confirmed resume returned no target. Binding the original registration and current issued start restored 9/9 in 35.47s.
2. **Authority and routes.** All six host tests failed in 34.93s before the detail and lookup existed. The next run failed 1/6 in 33.49s because the synthetic scratch session used the wrong creator. Correcting that fixture preserved the denial for other readers. The expanded selection passed 26/26 in 72.76s. A focused case then exposed the missing private detail cache header in 25.24s. The final integration run covers the fix.
3. **Desktop and signed fixture.** Two of 86 failed in 3.45s before the operation and peer existed. Adding the constrained map and controlled host replies restored 86/86 in 3.53s. The host suite separately passed 7/7 in 40.08s.

Only the focused reopen and cache-header reproductions filtered unrelated cases, three and six respectively. The selections below ran without filters or skips on local fixtures.

| Selection | Files | Passed | Vitest seconds |
| --- | ---: | ---: | ---: |
| Signed lookup, revocation, host, file authority and route checks | 6 | 35/35 | 119.49 |
| Checkout negotiation, resume, drain and admission | 4 | 36/36 | 157.07 |
| Inventory and adjacent contracts | 5 | 86/86 | 2.78 |
| Desktop transport and signed fixture | 2 | 86/86 | 3.53 |

These four selections cover 243 cases. The earlier focused runs overlap them. Biome checked sixteen files in 0.28s with fifteen informational suggestions. Contracts, API, desktop and E2E types passed in 14s, 58s, 4s and 4s during preparation. The API check preceded the last reopen and cache corrections. A separate API type check matched the exact source graph below and exited zero. The index gives no duration for that check. Its start and finish timestamps span 92s.

## Deviations and ownership

The fourteen planned files required two registry changes. The API authorization inventory includes the new authenticated POST. The desktop contract maps the exact operation and enforces the lowercase URL rule. The existing coverage matrix needed no change. No dependency or lockfile changed.

The later People and owner browser graph matches fourteen of these sixteen paths. It includes the signed helper and differs in its test and the desktop operation contract. Its results are recorded under 11-10. The lookup evidence here comes from the signed integration, contract and renderer selections.

## Reproduction commands

Run from the workspace root against disposable local fixtures. These are the project commands without private scheduling, configuration or output paths. The two filtered commands reproduce the previously failing selections.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/session-files.int.test.ts apps/api/src/modules/device/revoke-races.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-inventory.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/session-files.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/host-files.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/host-files.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts apps/api/src/authz.int.test.ts apps/api/src/modules/work-session/work-session-coverage.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts e2e/support/work-zone-device.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/session-files.int.test.ts -t 'fresh live inventory'
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/host-files.int.test.ts -t 'projects independent rights'
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/session-files.int.test.ts apps/api/src/modules/device/revoke-races.int.test.ts apps/api/src/modules/work-session/host-files.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts apps/api/src/authz.int.test.ts apps/api/src/modules/work-session/work-session-coverage.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-inventory.test.ts packages/contracts/src/desktop-operations.test.ts packages/contracts/src/work-session.test.ts packages/contracts/src/device-link.test.ts packages/contracts/src/work-session-files.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/checkout-negotiation.int.test.ts apps/api/src/modules/device/resume.int.test.ts apps/api/src/modules/device/drain.int.test.ts apps/api/src/modules/work-session/checkout-admission.int.test.ts
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/api/src/modules/device/session-files.ts apps/api/src/modules/device/hub.ts apps/api/src/modules/device/link.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/device/session-files.int.test.ts packages/contracts/src/work-session.ts apps/api/src/modules/work-session/host-files.ts apps/api/src/modules/work-session/file-authority.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/host-files.int.test.ts apps/desktop/src/main/workspace-transport.ts apps/desktop/src/main/workspace-transport.test.ts e2e/support/work-zone-device.ts e2e/support/work-zone-device.test.ts apps/api/src/authz.int.test.ts packages/contracts/src/desktop-operations.ts
```

## Source identity

The isolated source graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 16 paths above are compared with 11-04, whose ten recorded existing inputs also match the original preparation baseline. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 123,321 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of indexed check receipts from 17:53:41 to 18:30:12 UTC, including waits. Separate coordinator checks fall outside that measure.

- Existing inputs SHA-256 `d68dcf7df547639e783ffefd28ca6eb04c1c9dbf6355362392c8078901003246`
- Source SHA-256 `33f1437847dc1fef3f9e6814c1eea6ec3ab933b3743f7136d15a1499e5a09e6f`
- Per-file manifest SHA-256 `6607640b32c7a0a64e81d5b48c4ca6f0bdcac9dc149fa7083e6d1b9067e557c0`
- Source graph SHA-256 `0b1fb80b56b377e40495d2a2a97b10d05ecbc12810d5d3e6131c7af387072988`
- Private index of 28 checks SHA-256 `c833c0a9d9b41766dffad113b6e12e97f3ab1550f847f18fb606496d13bb9909`
- API type check after corrections SHA-256 `d8e49ac3e8e1138685eb27093638faa46f4d58e543481ecb77e4f18ecbac98f0`

## Remaining checks

Full browser enrollment and the packaged desktop journey remain separate checks. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 16 source hashes, the aggregate, the graph entries and all 28 indexed checks against their origins. Confirmed the API type check names the same graph and independently reconciled the unfiltered test totals.
