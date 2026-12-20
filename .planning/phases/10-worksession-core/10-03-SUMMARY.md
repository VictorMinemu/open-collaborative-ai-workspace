---
phase: 10-worksession-core
plan: "03"
subsystem: work-zone
tags: [api, contracts, postgres, redis, device-consent]
requires:
  - phase: 10-01
    provides: Signed Device Link peers and ordered command receipts
  - phase: 10-02
    provides: Requester-private launches and independent host consent
provides:
  - Owner acceptance and idempotent requester promotion
  - Command authorization carried to the signed device write
  - Reconciliation of issued commands after permission loss
affects: [10-04, 10-05, 10-06, 10-08, 10-11]
tech-stack:
  added: []
  patterns:
    - Keep the owner decision and the requester launch in separate tenant transactions
    - Hold current permissions through the socket write and release locks during private preparation
key-files:
  created:
    - apps/api/src/modules/work-session/admission-race.int.test.ts
  modified:
    - apps/api/src/modules/device/auth.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/admission.int.test.ts
    - apps/api/src/modules/work-session/admission.ts
    - apps/api/src/modules/work-session/bot-dispatch.int.test.ts
    - apps/api/src/modules/work-session/browser-approvals.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/modules/work-session/turn-mode.int.test.ts
    - apps/api/src/testing-work-session-core.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - Resume acceptance only from an authenticated owner retry or the original requester operation.
  - Existing normalized rows must match the original canonical request before the session can start.
  - A sent command remains open for an actual receipt after access changes. Reconnect cannot reissue it.
requirements: [WZ-01, WZ-14]
requirements-completed: []
coverage:
  - id: D1
    description: Concurrent owner decisions release one original prompt and one server-owned session.
    requirement: WZ-01
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/admission.int.test.ts#one owner acceptance creates one session and one first command"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/relay-order.int.test.ts"
        status: pass
    human_judgment: false
  - id: D2
    description: Host and requester authority must survive private preparation and the last send check.
    requirement: WZ-14
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/admission-race.int.test.ts#withdrawal wins after hydration"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/admission-race.int.test.ts#parks a sent prompt across revocation and accepts its real receipt once"
        status: pass
    human_judgment: false
actuals:
  tokens: 22663
  tasks: 2
  commits: 0
duration: 36m 6s
completed: "2026-12-15"
status: complete
---

# Phase 10 Plan 03: Host acceptance and command authorization Summary

**An owner can approve a teammate's pending start. The platform launches it under that teammate's current permissions and preserves the original turn across lost replies.**

## Scope and source

The local run began at `2026-12-15T20:32:42Z` and finished at `2026-12-15T21:08:48Z`. The parent graph was `44ce0e5cf9c2d3017c014690794b5ebd2d53f124f7032d81378d41b8f9dcab64`. The estimate uses 90652 characters of unified diff divided by four and rounded up, including the three positive fixtures.

SHA-256 covers each sorted relative path, NUL, file bytes and NUL. The summary has a separate checksum.

| Source | Files | SHA-256 |
| --- | ---: | --- |
| All sources | 14 | `c93bc361effaaac90ceec48fd622a441e6cb5fe03168b1cbb25909e9d061cbcf` |
| Planned paths | 9 | `91ff71b8cf3861f5d19613c4480f60b8a8e9f377e214740b1fc2da6ef25562a0` |
| Approved additions | 5 | `3502753a10b2d0d4e6a0211a036197b1921d9decff8fd588897407d17ee4fbf4` |
| Task 1 before expansion | 7 | `5f0ffe53644ce7370b2b003e31372315a2d8cd809d9f5d172021178feaeadccc` |

## Tasks delivered

1. The owner records a revision-checked decision on the verified device. A separate requester transaction claims it. Conditional activation, the reserved session, the conversation and the original prompt commit together with their audit records. A savepoint discards provisional writes and publication callbacks on refusal. The same owner decision or matching creation request can continue after interruption. Status reads never launch work. A viewer who loses read access gets no navigation target.
2. The relay carries private admission metadata from preparation through hydration. A launch and its reserved input keep the original requester. Later turns use the stored prompt author and the existing bot and human control checks. The final signed write checks the original command, device, project, admission, grant revision, membership and mode under short database locks. Stale commands lose their local workspace grant. Unissued commands receive a denial and have prompt data removed from the command row. An already issued command stays open for a late genuine acknowledgement and cannot be sent again after a recorded denial.

## Deviations from Plan

- **Rule 2, missing boundary checks.** The coordinator approved the strict `accept` variant in `packages/contracts/src/work-session.ts` and the scoped database functions in `packages/db/sql/post-migrate.sql`. Application roles still cannot update admission rows directly. The helper that checks an explicit requester's grant has no direct application or public execute privilege. The schema and migrations are unchanged.
- **Rule 1, older private records.** The new record authenticates the canonical request and its frozen context. For an older normalized record, the server checks the eight possible combinations of previously optional fields and requires a match to the original keyed digest. An unverifiable row fails closed and erases its intent.
- **Rule 3, positive caller setup.** The coordinator supplied the reviewed owner grants for `bot-dispatch.int.test.ts` and `browser-approvals.int.test.ts`. The separate Sam launch in `turn-mode.int.test.ts` now gets the owner's permission for the exact Mac project, Claude Code and default mode. The original membership, cap and revocation checks remain.
- **Rule 1, independent controller.** The wider queue tests found that checking a deactivated sponsor's membership on every later turn also blocked a different authorized person. Resolve later turns from the original stored prompt author. The current grant, device, team scope and the person's own permissions must still hold.
- This isolated delivery has no Git history. The coordinator owns shared tracking, joined verification and commits.

## Threat Flags

| Surface | File | Guard |
| --- | --- | --- |
| Owner and requester transitions | `packages/db/sql/post-migrate.sql` | Current tenant and actor, bound device identity, revision, decision and deadline |
| Command metadata | `packages/db/sql/post-migrate.sql` | System context, exact outstanding command and device. No input, fingerprint or general draft access. |
| Socket delivery | `apps/api/src/modules/device/hub.ts` | The final write is synchronous under current device authority. A displaced or expired socket cannot issue a command. |

## Test-first evidence

| Stage | Result | Seconds |
| --- | --- | ---: |
| Initial acceptance cases | 4 failed, 9 passed. The contract rejected acceptance. | 14.02 |
| Initial acceptance file after implementation | 13 passed | 18.35 |
| Expanded tracer before fixture repair | 10 failed, 8 passed. A deliberate owner change invalidated the shared signed link. | 49.54 |
| Tracer with a fresh signed peer after authority restoration | 18 passed | 31.16 |
| Tracer repeated before expanding | 18 passed | 30.73 |
| Task 1 Work Zone and daemon controls | 25 and 247 passed | 21.16 and 78.68 |
| First race file | 5 failed, 3 passed. Stale launches and a revoked prompt reached the peer. | 14.34 |
| Targeted receipt and system read | 2 failed, 8 unselected by name. A lost receipt became a failure and the scoped database read was absent. | 18.12 |
| Complete race file after authorization changes | 10 passed | 16.13 |
| Task 2 including prior controls | 35 passed, 1 failed. A positive caller received a pending request until its host granted consent. | 46.99 |
| Tracer after the first delivery changes | 18 passed | 49.15 |
| Task 2 with the exact test host grant | 36 passed | 51.40 |
| Initial wider S, A and Q run | 178 passed, 1 failed. The sponsor-loss test exposed the independent controller regression. | 155.58 |
| Upgrade, schema guard and row isolation | 103 passed across 3 files | 62.54 |
| U and Q including runtime and daemon | 809 passed across 7 files | 111.36 |
| Combined S, A, Q and both task groups after the author fix | 212 passed across 14 files | 201.00 |

The three final runs had no skips or failures. Overlapping groups are counted once in the combined integration run.

Together they covered 1,124 cases in 24 files. The first compiler pass caught an optional resumed-session branch. The route now checks the actual session before returning success. The corrected API, contracts and database typechecks passed on the final source in 43 seconds including the compiler slot. Biome checked all 13 affected TypeScript files with warnings treated as errors.

## Reproduction

Each Vitest invocation used one worker, synthetic accounts and an authenticated local peer. Integration used a disposable PostgreSQL and Redis stack in the shared database test slot. TypeScript used the shared compiler slot. Run from the repository root. The two individual controls used during task 1 are included in the wider groups below.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/admission.int.test.ts apps/api/src/modules/work-session/relay-order.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/device/revoke-races.int.test.ts apps/api/src/modules/work-session/turn-mode.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.int.test.ts modules/work-session/access.int.test.ts modules/work-session/backstop.int.test.ts modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/work-session/browser-approvals.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts apps/api/src/schema-guard.int.test.ts packages/db/src/rls-isolation.int.test.ts
# Final combined run with overlapping cases selected once
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/bot-dispatch.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/work-session/admission.int.test.ts apps/api/src/modules/work-session/relay-order.int.test.ts apps/api/src/modules/device/revoke-races.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.int.test.ts modules/work-session/access.int.test.ts modules/work-session/backstop.int.test.ts modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/turn-mode.int.test.ts modules/work-session/browser-approvals.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/contracts --filter @ocw/db --filter @ocw/api run typecheck
pnpm exec biome check --error-on-warnings apps/api/src/modules/work-session/admission.ts apps/api/src/modules/work-session/start.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/admission.int.test.ts apps/api/src/testing-work-session-core.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/device/hub.ts apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/device/auth.ts packages/contracts/src/work-session.ts apps/api/src/modules/work-session/bot-dispatch.int.test.ts apps/api/src/modules/work-session/browser-approvals.int.test.ts apps/api/src/modules/work-session/turn-mode.int.test.ts
```

## Remaining gates

WZ-01 and WZ-14 stay open for the remaining phase work. Grant management, reattachment checks, client review surfaces and native acceptance have separate plans. When a previously issued command loses authority and its real acknowledgement never arrives, its outcome remains unresolved. This slice does not manufacture completion. The controlled local runs do not establish browser, installed-client, physical-device or production acceptance. The coordinator must run `pnpm verify` on the exact joined tree before any commit.

## Self-Check: PASSED

All 14 source files and the new summary exist. The sorted manifest matches the files, including the two supplied fixture hashes. The added code scan found no unresolved stubs, focused-only cases or skipped tests. No commits were made in this mirror.
