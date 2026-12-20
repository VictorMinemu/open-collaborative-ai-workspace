---
phase: 10-worksession-core
plan: "15"
status: complete
subsystem: work-zone
tags: [approvals, work-zone, device-link, postgresql, claude-code, codex]
requires:
  - phase: 10-11
    provides: Attempt, device, grant and retirement records
  - phase: 10-14
    provides: Current queue, participant detail and command identity
provides:
  - Private approval detail for the current eligible human and neutral shared events
  - Server expiry, fresh authorization on repeat calls and verified runtime retirement
  - Single-call tool decisions in both adapters and cancellation on link loss
affects: [work-session, web, local-runtime, device-link, jobs, phase-11]
tech-stack:
  added: []
  patterns:
    - Commit one human decision and one command under the session lock.
    - Recheck the command and actor after hydration and before accepting a positive report.
    - Preserve queued work and require teardown evidence before replacing an instance.
key-files:
  created:
    - apps/api/src/modules/work-session/approval-authority.int.test.ts
    - apps/api/src/modules/work-session/approval-expiry.ts
    - packages/contracts/src/device-link.test.ts
  modified:
    - apps/api/src/lib/jobs.test.ts
    - apps/api/src/lib/jobs.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/browser-approvals.int.test.ts
    - apps/api/src/modules/work-session/event-provenance.int.test.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/local-runtime/src/claude/claude-runtime.test.ts
    - apps/local-runtime/src/claude/claude-runtime.ts
    - apps/local-runtime/src/codex/codex-runtime.test.ts
    - apps/local-runtime/src/codex/codex-runtime.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/web/components/work-zone/session-view.test.ts
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/lib/use-live-session.test.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/jobs-schema.ts
key-decisions:
  - The platform owns the session grant and sends a fresh one-call decision for each eligible tool request.
  - Retirement requires the matching authenticated stop result or explicit absence in authenticated inventory.
  - A global scheduled job discovers only organization IDs and reconciles each page inside its tenant.
requirements: [WZ-08, WZ-03, WZ-01]
requirements-completed: []
duration: "9h 9m 1s"
completed: "2026-12-16"
actuals:
  tokens: 31557
  tasks: 3
  commits: 0
---

# Phase 10 Plan 15 — Work Zone approval authority and retirement

**The platform now decides each scoped tool request against the current actor, attempt, tool and device. Withdrawal retires the affected runtime while preserving cloud history and waiting work.**

The first execution began at 2026-12-16T03:33:23Z. The continuation resumed at 2026-12-16T12:19:41Z and finished at 2026-12-16T12:42:24Z. Elapsed duration includes the interruption. The continuation verified the recorded tracer and resumed task 2. The coordinator owns the combined project records and commit gate.

## Delivery

1. A participant sees the shared waiting marker. Only a fresh authorized detail read can show the protected request and enable a decision. The viewer grant and the individual request must both allow the action. A losing decision refreshes without replay. A denial comment stays on the protected row. Shared events omit the inputs. The existing browser audit keeps only the tool and origin for request context. Folder decisions remain owner-only and single-use.
2. The API binds pending approvals to the issued attempt and enforces a ten-minute deadline in PostgreSQL. It reconciles decisions on access changes, reconnect, dispatch and a scheduled sweep. The sweep pages through 100 organization IDs and up to 32 sessions per tenant transaction. The API checks the command, actor, scope and deadline before dispatch and before appending a positive report. It revokes stale grants under lock, fences legacy instances and redelivers the same stop until a matching teardown or fresh inventory confirms removal. The replacement discards the old provider conversation reference and outstanding launch commands. The platform retains the conversation history and the queued successor.
3. Claude no longer caches tool permissions. Codex command and file decisions use a single acceptance. Codex additional-permissions replies use the current turn scope. The daemon cancels callbacks on link loss, rejects delayed permission and waits for the adapter and checkout cleanup before reporting successful retirement. Wrong-generation and ordinary acknowledgements cannot release the fence.

## Source identity

The parent projection contains 7,022 nonplanning files with digest `7027944025387272c19f550b2a8c4a1fa693ac009b033189038a888a1b2d634e`. Each group digest uses the sorted relative path, NUL, raw file bytes and NUL. The 27 changed files exclude this summary. The unified diff contains 126,227 characters, or 31,557 estimated tokens on the plan scale.

| Record | SHA-256 |
| --- | --- |
| First passing tracer | `498203a79ea7b4860f6c8356016491e9fdda5df85d38f8cf0053baf3848cfc40` |
| Final source group | `ba7c93eecfd29e50fb889d22d7f8ac45d84665816f0d7528ebce8fb80d1b8afb` |
| Sorted per-file manifest `sources.sha256` | `b527dce0287698eafc87f368cea948a0ef49cf61189f2b9149052e98aa35fd5d` |
| Local test receipts `checks.tsv` | `5cbaf46ac324fb6401dccc8b1700b8dcf4f980229c07b1961468a1fba2d74c96` |

## Verification

Counts describe individual runs with overlap. Complete green selections had no skips.

| Stage | Evidence |
| --- | --- |
| Task 1 before implementation | Five of 11 API cases failed in 17.16 s. Three of 113 web cases failed in 4.67 s. |
| Task 1 tracer and repeat | Work Zone and browser approvals passed 37/37 in 49.60 s and 42.19 s. Web passed 113/113 in 5.33 s and 4.99 s. Daemon passed 253/253 in 82.26 s. |
| Task 2 before implementation | Six of 19 integration cases failed in 49.32 s. Eight of nine extended authority cases failed in 29.42 s. Two of 44 contract and job cases failed in 1.42 s. |
| Task 2 after implementation | Catalog and retirement contracts passed 44/44 in 1.53 s. The first five-file API run passed 53/59, exposing a missing consent lookup for a second controller. The corrected run passed 59/59 in 81.25 s. Daemon passed 253/253 in 88.42 s. |
| Task 3 before implementation | Six selected daemon and adapter cases failed in 18.24 s. The filter omitted 678 other cases and affected the Claude coverage hook. One of two retirement payload checks failed in 551 ms. An initial type check caught an unvalidated payload access. A later three-case daemon check caught an early assertion on the second receipt. It omitted 252 other cases. |
| Reconnection and retirement | An unconfirmed legacy launch stayed eligible after removal in one of nine cases, reproduced in 21.88 s. The corrected nine-file group, including S, the two retirement proofs, pending queue, stale launch, folder, provenance and browser coverage, passed 103/103 in 172.88 s. |
| A and remaining Q | Seven access, visibility, reauthorization and dispatch files passed 132/132 in 128.30 s. |
| Adapter and daemon controls | Provider fixtures and contracts passed 431/431 in 6.46 s. The first full runtime group passed 725/726. An old maintenance fixture answered a different session from the one that asked. With that corrected, 725/726 passed during concurrent checks. The standalone supervised child missed its 1.7-second connection window. Its isolated run passed in 12.25 s with 254 other cases filtered. The staggered four-file runtime selection passed 726/726 in 107.89 s on unchanged sources. |
| Web, U and types | Web passed 113/113 in 7.87 s. Contracts, jobs and Git passed 139/139 in 15.25 s. API, web, local runtime, contracts and database type checks passed. Biome checked all 26 TypeScript files without warnings or errors. |

### Reproduction

These commands use pinned local dependencies. The machine's PostgreSQL and compiler slots serialized the respective runs. `MANIFEST` denotes the sorted per-file manifest above.

```bash
W=apps/api/src/modules/work-session
D=apps/local-runtime/src
P=packages/contracts/src
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{browser-approvals,approval-authority,event-provenance,folder-reconnect,folder-edges,interrupt-order,dispatch-authority,start}.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{access,backstop,viewer-fields,steer,turn-mode,bot-dispatch}.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$D"/{claude/claude-runtime,codex/codex-runtime,daemon,device-link}.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$P"/{work-session,work-steer,device-link}.test.ts "$D/git.test.ts" apps/api/src/lib/jobs.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/session-view.test.ts apps/web/lib/{workzone-queries,use-live-session}.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p apps/local-runtime/tsconfig.json
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p packages/db/tsconfig.json
pnpm exec biome check --diagnostic-level=warn $(cut -c67- "$MANIFEST" | grep -v '\.sql$')
```

## Deviations from plan

1. **Rule 2.** The approved participant hooks and their tests refresh neutral markers through the protected detail read. An outdated decision invalidates the view without submitting a second request.
2. **Rule 2.** The existing job catalog, database schema declarations and post-migration SQL register the empty sweep and limit cross-tenant discovery to organization IDs. System consent checks for a second decider require a matching stored positive decision and its bound command.
3. **Rule 2.** The approved Device Link contract and daemon tests distinguish an authenticated teardown result from command receipt. The added provenance cases verify tenant, device, prompt and report matching.
4. **Rule 1.** The retirement transaction supersedes the previous launch, configuration and approval commands. The updated maintenance fixture answers the current callback's own session. The replay assertion waits for the second receipt before comparing both responses.

## Handoff and limits

The tests used synthetic members, simulated runtimes, signed local peers and disposable PostgreSQL and Redis. No live accounts, vendor traffic, external CI, browser acceptance or native qualification were used. Older peers need an authenticated inventory proving the affected session is absent. An unconfirmed retirement keeps execution blocked. The isolated projection has no Git history or global state changes. The coordinator must run `pnpm verify` against the exact combined tree before any commit.

## Self-Check: PASSED

All 27 changed paths exist and match the sorted manifest and aggregate source digest. All 36 local receipts match their logs. The complete selections above passed with no skipped cases. The source scan found no new stubs, skipped tests or deferred plan checks. No commits were expected in the isolated projection.
