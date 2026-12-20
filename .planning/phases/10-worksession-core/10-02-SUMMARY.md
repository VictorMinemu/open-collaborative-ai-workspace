---
phase: 10-worksession-core
plan: "02"
subsystem: work-zone
tags: [api, contracts, postgres, redis, device-consent]
requires:
  - phase: 10-01
    provides: Signed peer fixtures and reliable command acknowledgement
provides:
  - Private Work Zone launch requests and recoverable operation receipts
  - Host consent checks scoped to the device, generation, project, runtime and mode
  - Requester withdrawal, host refusal and scheduled erasure of expired intent
affects: [10-03, 10-04, 10-05, 10-06, 10-13]
tech-stack:
  added: []
  patterns:
    - Keep private intent separate from active sessions and their audiences
    - Serialize operation retries and lock terminal decisions against the database clock
key-files:
  created:
    - apps/api/src/modules/work-session/admission.int.test.ts
    - apps/api/src/modules/work-session/admission.ts
    - docs/adr/0085-work-session-admission.md
    - packages/db/drizzle/20261216100000_work_admission/migration.sql
    - packages/db/drizzle/20261216100000_work_admission/snapshot.json
  modified:
    - apps/api/src/modules/work-session/backstop.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/scratch-expiry.ts
    - apps/api/src/modules/work-session/start.int.test.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/modules/work-session/viewer-fields.int.test.ts
    - apps/api/src/realtime-reauth.int.test.ts
    - apps/api/src/testing-workzone.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/api/src/workzone.int.test.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/rls-isolation.int.test.ts
    - packages/db/src/schema/app.ts
key-decisions:
  - Ordinary repositories require independent host consent even on service machines.
  - Only the requester can recover status. Owners see a separate limited review projection.
  - Expiry blocks use immediately. Maintenance erases expired intent in bounded tenant batches.
requirements: [WZ-01, WZ-14]
requirements-completed: []
coverage:
  - id: D1
    description: The upgrade preserves old histories and grants no new launch authority.
    requirement: WZ-01
    verification:
      - kind: integration
        ref: "apps/api/src/upgrade.int.test.ts#legacy sharing preserves read access but authorizes no new launch"
        status: pass
      - kind: integration
        ref: "packages/db/src/rls-isolation.int.test.ts"
        status: pass
    human_judgment: false
  - id: D2
    description: A personal device cap alone creates no runtime command.
    requirement: WZ-14
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/start.int.test.ts#a remote plan-capped start requires an independent host grant"
        status: pass
    human_judgment: false
  - id: D3
    description: Only the owner can refuse and only the requester can recover the outcome.
    requirement: WZ-14
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/admission.int.test.ts#only the verified owner sees and refuses this request"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/admission.int.test.ts#lost creation and decision responses recover one requester status"
        status: pass
    human_judgment: false
actuals:
  tokens: 722444
  tasks: 3
  commits: 0
duration: 36min 26s
completed: "2026-12-15"
status: complete
---

# Phase 10 Plan 02: Private Work Zone launch requests Summary

**An eligible teammate can request a session without sending their first instruction to the host. The requester can recover the same reserved session and outcome after losing a response.**

## Scope and source

Started on `2026-12-15T19:55:00Z` and finished on `2026-12-15T20:31:26Z`. The isolated parent graph was `0387a3caafc7d2d58c4b1bc33083afc576b017470bfae21cba2f8b1a25df58c6`. The change estimate uses 2,889,773 characters in the unified diff divided by four and rounded up. It includes the entire generated 110,755-line snapshot.

SHA-256 covered each sorted relative path followed by NUL, raw bytes and NUL. The summary is separate.

| Source | Files | SHA-256 |
| --- | ---: | --- |
| All sources | 19 | `766f17a995a8f189bea894a24a6c8c065ac2cd484c705029738cbdd91622712e` |
| Planned paths | 14 | `1eb2828ed38765365cd7e4fa9831e6f6d1fd0f4e476f01ad52b88d7a3a92cbef` |
| Approved additions | 5 | `d729fa21e7db1a2d9f7b2cf4dd35c0ffde71d11394abf411c3cd7ad5110cb9f0` |
| Final tracer paths | 5 | `064494316eb0060df2de1559eb65d1204b8f8ffb0f06ac6f34ec2bd8c8b495c0` |

## Tasks delivered

1. Generated the additive migration from the single `20261216090000_work_checkout` tip with `pnpm db:generate --name work_admission`. Only the generated directory timestamp moved to its reserved slot. Snapshot `340b84be-fd7c-481f-94ce-451fc2810377` links to `90227dde-d447-44f2-9e59-6e6ef3dd1328`. All 200 prior migration and snapshot checksums matched. Populated upgrade, empty installation and repeated post-migrate checks cover tenant-composite keys, active history, nullable lifecycle times, private launch intent and owner-limited grants. ADR-0085 describes rollback to a compatible reader with remote starts disabled if consent cannot be checked.
2. Preserved the active runtime status vocabulary. An eligible unapproved remote HTTP start returns a strict 202 receipt before account selection, conversation creation or dispatch. A live grant records its revision on one session admission. Owner launches, temporary scratch and reserved isolated folders keep their own controls. Missing consent throws a typed conflict for synchronous internal callers. The explicit positive fixture `grantWorkHost(stack, ownerClient, { deviceId, projectId, runtime, maxMode, teamId? })` checks the signed owner and project in the tenant transaction. No general sharing or start helper grants consent.
3. Added requester lookups by request or operation, a bounded owner list, refusal and withdrawal. The keyed canonical fingerprint survives erasure. Concurrent repeats recover the same ID. A changed request under that operation returns 409. Only a fresh session read decision enables navigation. Reads use database time without changing state. Terminal decisions lock the request, compare the revision and deadline, erase intent and audit once. The hourly Work Zone scan retires at most 100 expired requests per tenant per tick and skips human-held locks. Eligibility ends at 24 hours even if physical erasure must wait.

## Local verification

The checks used Node 24.22.1 and pnpm 12.8.1, one worker, local signed synthetic peers and disposable PostgreSQL and Redis. Database invocations used the shared PostgreSQL slot. Compilation used the separate typecheck slot.

| Check | Evidence |
| --- | --- |
| Tracer | The first clone lacked migration ownership and failed in 8.52 s. After correcting that fixture the intended assertion failed on the missing lifecycle column in 8.53 s. Each focused invocation filtered 44 other cases. Upgrade and schema checks passed 52/52 in 29.21 s, then 52/52 in 28.95 s before expansion. Work Zone passed 25/25 in 19.35 s and the daemon passed 247/247 in 71.67 s. |
| Remote request | The raw remote start returned 200 instead of 202. The three-file run passed 57/58 in 39.32 s. The owner review and status cases exposed six failures with 16 passes in 15.38 s. The focused lifecycle assertion failed with eight filtered in 9.73 s. |
| Expiry and fixture setup | The first combined admission and start run passed 33/35 in 22.69 s. It exposed the missing maintenance erasure and a team-project positive setup without explicit consent. All five HTTP files then passed 82/82 in 46.39 s. |
| Isolation | The exhaustive seed assertion failed on the absent grant row in 6.24 s with 50 filtered. The complete database isolation suite then passed 51/51 in 6.95 s. |
| Access and history | Three old cross-owner setups received 202. The first run had 55 passes, one failure and 28 unreachable cases in 83.93 s. With explicit fixture consent, before the final owner guard, 71 passed in 500.79 s while scratch and rename setup timed out before 13 cases. Rename logged refused local Redis connections. The two unchanged files passed 13/13 on fresh services in 22.41 s. |
| Owner authority | A matching grant survived an explicit owner device denial. The focused assertion received 200 instead of 202 in 12.17 s with eight filtered. After a live owner permission check, all five HTTP files passed 82/82 in 54.14 s including restoration, lost responses, retries, races and unchanged queue controls. |
| Final repeats | On the frozen source the combined contract, Git and daemon controls passed 339/339 in 82.39 s. The final migration and schema repeat passed 52/52 in 51.03 s. The daemon repeat passed 247/247 in 104.15 s. |
| Static checks | Contracts, database and API typechecks passed in 42 s. Biome checked 15 TypeScript files with zero errors or warnings and ten existing informational template suggestions. |

The principal checks ran from the repository root.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts apps/api/src/schema-guard.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/testing-workzone.int.test.ts apps/api/src/modules/work-session/admission.int.test.ts apps/api/src/authz.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/access.int.test.ts modules/work-session/backstop.int.test.ts modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts modules/work-session/rename.int.test.ts modules/work-session/settle.int.test.ts modules/work-session/scratch.int.test.ts apps/api/src/schema-guard.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/scratch.int.test.ts modules/work-session/rename.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 packages/db/src/rls-isolation.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/daemon.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/contracts --filter @ocw/db --filter @ocw/api run typecheck
pnpm exec biome check --error-on-warnings packages/db/src/schema/app.ts apps/api/src/upgrade.int.test.ts packages/contracts/src/work-session.ts apps/api/src/testing-workzone.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.ts apps/api/src/modules/work-session/admission.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/admission.int.test.ts apps/api/src/modules/work-session/scratch-expiry.ts packages/db/src/rls-isolation.int.test.ts apps/api/src/modules/work-session/backstop.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts
```

## Deviations from Plan

- [Rule 2] The existing maintenance tick gained the small expiry call in `scratch-expiry.ts` so abandoned intent is erased even if no human returns. No new service or queue was added.
- [Rule 3] The exhaustive database catalog required real positive tenant rows in `rls-isolation.int.test.ts`. It now tests each new relation as the intended user and through foreign and unrelated access.
- [Rule 3] The named positive starts in `backstop.int.test.ts`, `viewer-fields.int.test.ts` and `realtime-reauth.int.test.ts` needed explicit project consent. Raw pre-consent and denial tests remain intact. The coordinator approved these five extra paths.
- [Rule 1] A revoked owner permission must also pause use of an otherwise matching grant. The resolver now checks the current owner on the verified device under the admission transaction.

## Remaining work

WZ-01 and WZ-14 remain open across the phase. Owner acceptance and promotion belong to 10-03. Public grant management, reattachment, proposal rollback and bot refusal proofs belong to 10-04. Client handling of 202 and recovery belongs to 10-05. Other cross-owner success fixtures and the headless server flow need explicit consent in the joined tree. The coordinator has a separate list of candidate callers. This plan used no browser, packaged client, real credentials, physical device or external CI.

## Task commits

The coordinator owns the joined tree, global planning records and commits. This isolated, non-Git execution staged and committed nothing. A passing `pnpm verify` on the exact combined tree remains required before committing.

## Self-Check: PASSED

All 19 source paths were present and matched the recorded sorted checksums. No required scoped tests remain skipped. The scan found no new unfinished stubs or dependencies.
