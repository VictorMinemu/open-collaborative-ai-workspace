---
phase: 10-worksession-core
plan: "11"
subsystem: work-zone
tags: [prompt-identity, PostgreSQL, origin, audit, queue]
requires:
  - phase: 10-09
    provides: Current reader decisions for linked files and session details
  - phase: 10-10
    provides: One-use origin confirmations bound to signed devices and installed requests
provides:
  - A single operation receipt for first instructions and later prompt submissions
  - A distinction between the typing device and the execution host
  - Durable queue and approval identity on the linked Work Zone database tip
affects: [10-12, 10-13, 10-14]
tech-stack:
  added: []
  patterns:
    - Use tenant-scoped receipts and a keyed digest of canonical intent.
    - Verify a typing-device claim before locking the operation and session.
    - Recheck current read and action rights before returning a prior prompt.
key-files:
  created:
    - apps/api/src/modules/work-session/prompt-identity.int.test.ts
    - apps/api/src/modules/work-session/prompt-identity.ts
    - packages/db/drizzle/20261216102000_work_prompt_identity/migration.sql
    - packages/db/drizzle/20261216102000_work_prompt_identity/snapshot.json
  modified:
    - apps/api/src/modules/work-session/admission.ts
    - apps/api/src/modules/work-session/bot-start.int.test.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/proposals.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/api/src/workzone.int.test.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
    - packages/db/src/rls-isolation.int.test.ts
    - packages/db/src/schema/app.ts
key-decisions:
  - The operation key is unique to the organization, original user and acting principal. The verb and target are bound to that key.
  - Retries recheck the permissions required for the original prompt or queue action.
  - A private admission binds the original identity before its owner decides. Terminal audit reads only the original allowlisted audit fields.
  - Application column grants keep original identities immutable and permit queue changes and foreign key cleanup.
requirements: [WZ-04, WZ-05, WZ-08]
requirements-completed: []
coverage:
  - id: P1
    requirement: WZ-08
    description: Existing approvals have no evidence for a reusable allowance after upgrade.
    verification:
      - kind: integration
        ref: "apps/api/src/upgrade.int.test.ts#a pending legacy prompt keeps its original order and unknown origin"
        status: pass
  - id: P2
    requirement: WZ-05
    description: Distinct controllers can share a queue and recover a permitted result under the original operation.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/prompt-identity.int.test.ts#two retries commit a single author and operation"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/prompt-identity.int.test.ts#waits for a conflicting launch key before taking the session lock"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/prompt-identity.int.test.ts#recovers and activates an identical uppercase launch key"
        status: pass
  - id: P3
    requirement: WZ-04
    description: The original author and server-confirmed desktop survive retries and a different host owner’s decision.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/prompt-identity.int.test.ts#desktop A asks once on execution host B"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/prompt-identity.int.test.ts#keeps the reserved desktop author through acceptance, withdrawal and expiry"
        status: pass
actuals:
  tokens: 738560
  tasks: 3
  commits: 0
duration: 47m 5s
completed: "2026-12-16"
status: complete
---

# Phase 10 Plan 11 — Prompt identity, retries and execution hosts

**A member can retry a prompt without queuing a second turn. The API preserves the original author, typing client, execution host and creation time even when the host owner approves the first prompt later.**

## Delivery

Local execution ran from `2026-12-16T00:50:12Z` to `2026-12-16T01:37:17Z`. All 7,013 original inputs matched graph-1009 at `7950d1b596b87a3b3478b0fa10a16252d135e0c4c8c87c40a8d56378210311e9`. The source counts exclude this summary. Each aggregate hashes the sorted relative path, a zero byte, the file bytes and a second zero byte.

| Scope | Files | SHA-256 |
| --- | ---: | --- |
| Database tracer and isolation test | 6 | `d7e6f096a596b1ce0c74d2e9aca08e7c3aa0d23975c646206da6146b9217d683` |
| Task 2 before the image fixture correction | 16 | `d7b521823d5622f81c6fed0b9058a39e26c3b8b6d9ed7632f099e8354e152d0c` |
| Task 2 after the image fixture correction | 16 | `983f8d0b032ee4908eb27070d15c05b3871d0adc55bfc7a348c1354fdc2783dc` |
| Task 3 before lock ordering | 17 | `8dc0c196af94941b8d39187a6ad7f9c7e418143612792e6a67e926da42563b8a` |
| Task 3 after lock ordering | 17 | `f969c35eefe9f4494485bae3ce81082c48322ff4ad9ab206b44077e2f483aad4` |
| Uppercase retry change | 2 | `013d2823a58bd661ec7ac6664b6e93cd9e5c81e286714c493c69852c5a6d69f2` |
| Final plan files | 13 | `b896830f4dca579e9f1cf9914ce92b0fbea38f410f3f2b4005ff9330d07bf1cd` |
| Reviewed additional sources | 4 | `52f8d7685ace6d5f0d0efa1b2468f9107df49d78d68d3b8edbe166756681adc6` |
| Final delivery | 17 | `10fef638e96674a8eff5602c454bcd63360d308c7520dcc7f9011e1190397988` |

The two-space `sources.sha256` manifest has SHA-256 `20121554d78d7f5430a50a34b2e6e4002579294912da1cbd124e261339cde9c8`. The two-file delta is recorded separately in `caseDelta.sha256` with manifest SHA-256 `e8e95b55adfd4140c280b9455748467715076cbab8dd4e8aed64a8c0d7a99ac2`. Its other 15 source hashes are unchanged. The realized token estimate divides the unified diff length by four. Of 2,954,237 characters, 2,837,935 come from the generated snapshot and 13,358 from the generated SQL.

### Database compatibility

The pinned `pnpm db:generate --name work_prompt_identity` generated the migration from the actual installed tree. Only its new directory timestamp changed to the reserved `20261216102000_work_prompt_identity`. All 103 snapshots form a graph with a single tip `a9585557-bb25-4637-8bd9-ba57ecf9f22f`, linked directly to `2a129b34-34f2-49da-b85b-6b3a5f2ae9f9` in `20261216101000_work_participants`. The 13,066-byte SQL file hashes to `9c70e1bae3f631c80a46f434def14a886d2f724da5f87002904c2fa89176e9d7`. Its four new tables, 19 foreign keys and 11 checks are additive.

The migration preserves former order and author records. Historical prompts keep unknown origin and nullable delivery evidence. Queue versions start at one, priority at normal, with one waiting run-next slot per session. Existing approvals cannot establish a reusable session allowance. New revision, receipt, allowance and retirement records stay tenant-bound, with retirement tied to the corresponding stop command. The application role updates only mutable prompt and approval columns. Tests check both effective privileges and actual writes for all 25 protected columns after migration and reapplication.

A reader rollback can keep the expanded database and project the original fields. Both tenants retained the old projection through repeated migration. Preserve the new columns, receipts and policies during rollback. An older writer cannot guarantee retry deduplication or signed attribution, so keep those writes on a compatible API.

### Submission and attribution

1. The API verifies the author under the current tenant. A retry must match a server-keyed digest of the canonical payload, including ordered files, requested delivery and learning input. Conflicting content, targets or verbs return 409. An authenticated member sees only a currently permitted result and its currently readable attachments. A missing key gets a fresh UUID. An approved proposal uses its existing approval ID. A sponsor and the agent remain distinct. Separate actions in one agent turn retain separate identities.
2. The signed binding is consumed in the caller's transaction before the operation and session locks. A confirmed desktop can differ from the execution host. An unpaired desktop, mobile session, web session and agent have no claimed typing device. The authorized response carries identity. Shared events and replay clear the device reference and omit private origin, client and operation fields.
3. The admission context binds the reserved prompt and origin to the original request. Activation uses its original requester, time and ID. Expiry, rejection, withdrawal and failed promotion use the uniquely matching pending audit event for the approved identity fields. The owner and maintenance task need no draft read grant. Creation audit carries IDs, enums, timestamps and counts. An unconfirmed delivery stays null in the queued event.
4. The typed modes are queue, steer and interrupt. `permissionMode` remains separate. Ordinary submission still accepts omitted mode or explicit queue. Target-aware steer and interrupt requests belong to 10-13. Existing steering records the join only on the confirmed event, and an own turn records queue delivery.

## Verification

All checks used synthetic data in the isolated offline tree. The coordinator's database slot serialized each PostgreSQL and Redis group, the compiler slot bounded each typecheck and every Vitest group used one worker. Durations shown for tests exclude slot waits. Some groups overlap. The private evidence index covers 37 check logs and has SHA-256 `c77344b3523cced39fbd6879ff7c364f66645d026e913b2ecf2abfb1ad2dab01`.

### Test-first results

| Step | Before | After |
| --- | --- | --- |
| Legacy upgrade | Missing prompt identity columns. One failure in 14.00s with 46 excluded by the name filter. | Upgrade and schema 54/54 in 58.73s, then 54/54 in 39.38s. Tenant isolation 51/51 in 11.79s. |
| Role privileges | Runtime role held table-wide UPDATE. One failure in 10.67s, 46 filtered. | Upgrade, schema and isolation 105/105 in 55.81s. The unchanged two-file tracer repeated 54/54 in 38.95s before expansion. |
| Task 1 controls | Original signed and legacy controls retained. | Work Zone 25/25 in 23.42s and daemon 247/247 in 83.33s on the first tracer. The revised grants ran again under tasks 2 and 3. |
| Operation identity | Three failures in 13.11s. A duplicate direct submission returned 403, duplicate launches disagreed and a legacy caller had no operation ID. Both sponsored and proposal checks failed in 18.24s, 52 filtered. | The first implementation passed 2/3 in 14.60s. Recording the synthetic image rendition size fixed the remaining fixture. Full caller group 83/83 in 65.30s and daemon 247/247 in 82.56s. |
| Origin and audit | Four failures and 45 passes in 44.33s. A supplied device field was accepted, audit keys were incomplete and the signed origin was missing on current and deferred work. | Work Zone, prompt identity, origin, admission and bot starts passed 69/69 in 75.90s. |
| Concurrent reservation | Holding a launch key blocked a nonwaiting session lock. One failure in 12.20s with five filtered. | The five-file group including the row-lock witness passed 70/70 in 73.80s. |
| Uppercase retry | An identical launch key returned 409 in place of the original 202. One failure in 13.35s with six filtered. | The five-file recheck passed 71/71 in 67.29s. |
| Remaining S, Q and H plus adjacent admission, sponsor and memory controls | Full files. | 194/198 in 197.87s. Four inherited settlement failures remained on this input. |
| U and adapter feedback, including the final daemon repeat | Full files. | 810/810 in 109.42s |

Name filters were used only to obtain initial failures. The complete successful selections have no excluded or skipped cases. The local TypeScript checks for API, contracts and database passed in 46s, 5s and 2s respectively including slot acquisition. Biome checked 14 TypeScript files with no changes or errors. After the UUID correction the API typecheck passed in 43s including slot acquisition. Biome rechecked all 14 files in 253ms. The nine informational template-literal suggestions all refer to pre-existing lines in the database schema and isolation suite.

### Reproduction commands

Run from the repository root inside the approved local slots. Migration generation was a one-time authoring action.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts apps/api/src/schema-guard.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/upgrade.int.test.ts apps/api/src/schema-guard.int.test.ts packages/db/src/rls-isolation.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-identity.int.test.ts apps/api/src/modules/work-session/memory-growth-prompt.int.test.ts apps/api/src/modules/work-session/bot-start.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/prompt-identity.int.test.ts apps/api/src/modules/device/prompt-origin.int.test.ts apps/api/src/modules/work-session/admission.int.test.ts apps/api/src/modules/work-session/bot-start.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/steer.int.test.ts apps/api/src/modules/work-session/turn-mode.int.test.ts apps/api/src/modules/work-session/bot-dispatch.int.test.ts apps/api/src/modules/work-session/browser-approvals.int.test.ts apps/api/src/modules/work-session/rename.int.test.ts apps/api/src/modules/work-session/settle.int.test.ts apps/api/src/modules/work-session/scratch.int.test.ts apps/api/src/schema-guard.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts apps/api/src/modules/work-session/host-grants.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/work-session/memory-growth-prompt.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts
pnpm --filter @ocw/api run typecheck
pnpm --filter @ocw/contracts run typecheck
pnpm --filter @ocw/db run typecheck
pnpm exec biome check packages/db/src/schema/app.ts apps/api/src/upgrade.int.test.ts apps/api/src/modules/work-session/start.ts apps/api/src/modules/work-session/controller.ts apps/api/src/modules/work-session/prompt-identity.ts packages/contracts/src/work-session.ts apps/api/src/modules/work-session/prompt-identity.int.test.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/admission.ts apps/api/src/workzone.int.test.ts packages/db/src/rls-isolation.int.test.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/work-session/bot-start.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts
```

## Deviations from Plan

- [Rule 2] The coordinator approved the exhaustive tenant catalog in `packages/db/src/rls-isolation.int.test.ts`. The final grant design protects individual columns under the application role while preserving foreign key maintenance and independently owned synthetic fixture setup.
- [Rule 2] The coordinator approved `apps/api/src/modules/work-session/service.ts` for current DTO shaping, original permission decisions, shared replay filtering and recorded delivery. Existing receipt and execution-grant handling stays in place.
- [Rule 2] The coordinator approved targeted assertions in `bot-start.int.test.ts` and `proposals.int.test.ts`. They verify the sponsor, agent, confirmed human approver and exact audit keys.
- [Rule 1] The first task 2 compiler run required explicit discrimination of the scratch and project targets. The original synthetic image needed its recorded rendition size. Neither correction changes application policy.
- [Rule 1] A first-launch retry and a conflicting later submission used opposite lock orders. The HTTP route now consumes origin, locks the principal's operation and then locks the session. A real PostgreSQL waiter proves that the session row remains available during the operation wait.
- [Rule 1] An identical uppercase operation ID failed on replay because PostgreSQL returns a lowercase UUID. The request digest and historical context binding retain the original spelling. UUID comparison uses the normalized value. The test covers pending, accepted and mismatched requests.

## Integration boundary

The only failures in the 13-file controls were four cases in `apps/api/src/modules/work-session/settle.int.test.ts`. The coordinator reproduced these on graph-1009, before the 10-11 edits. They reported that explicit fixture grants corrected them on graph-1009f at `9f65aa9bb8894ff4213d548db527e309caa0ebbfe07ffb3db51a564b9ae37518`. This isolated tree keeps that fixture unchanged. The coordinator owns the repeat with the corrected fixture on the integrated source. The other 12 files passed here.

## Threat Flags

| Boundary | Change | Verification |
| --- | --- | --- |
| Stored identity | Immutable actor, host, request and approval target fields with tenant-bound references. | Two tenants, populated upgrade, repeated privilege checks, attempted writes and cleanup. |
| HTTP and Device Link | Only an authenticated device confirmation can name the typing host. | A different execution host, rotated generation, fresh challenge on retry, unpaired and mobile clients, forged fields and signed device controls. |
| Pending requests | A first instruction keeps the original actor and signed evidence. Audit evidence is parsed again for terminal records. | Activation, repeated acceptance, withdrawal, expiry and the existing requester-only access suite. |

## Handoff

The local executor made no commits, installations, external requests or changes to central planning state. The coordinator owns the integrated source, browser and native acceptance, shared GSD records, and `pnpm verify` on the exact combined tree before any commit. The signed fixtures use a real local API and synthetic peers. They do not establish a packaged desktop, physical hardware or production run.

WZ-04, WZ-05 and WZ-08 remain open at phase level. The next plans own active version conflicts, priority scheduling, target-aware controls, the coordinated caller switch and approval lifecycle. Callers without an operation key create separate intents. The stored keyed fingerprints must stay verifiable under the workspace key for matching retries.

## Self-Check: PASSED

This check covers artifact integrity. The settlement results are recorded above. All 17 files match the source manifest. The parent comparison used saved originals for modified files. It verified every original path and found no unrelated parent changes. The added lines contain no new disabled tests, suppressed type diagnostics or unfinished stubs. The separate summary checksum is recorded in the private handoff.
