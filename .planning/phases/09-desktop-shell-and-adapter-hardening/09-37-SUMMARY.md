---
phase: 09-desktop-shell-and-adapter-hardening
plan: "37"
subsystem: desktop
tags: [work-zone, device-link, checkout, desktop, release-evidence]
requires:
  - phase: 08-26
    provides: Signed enrollment, retired bearer and live revocation
  - phase: 09-08
    provides: Mode and provider review
  - phase: 09-14
    provides: Authorized immutable diff base
  - phase: 09-16
    provides: Physical conflict and explicit copy choice
  - phase: 09-26
    provides: Ordinary bundled workspace and protected reporter
  - phase: 09-28
    provides: Negotiated park and authenticated adoption
  - phase: 09-29
    provides: Independent package inspection and installed observer
  - phase: 09-36
    provides: Protected release and installed transition requirements
  - phase: 09-38
    provides: Reviewed service distribution targets
provides:
  - Two signed recording adapter journeys across an interrupted owner and desktop relaunch
  - A redacted evidence comparator and receiving contracts for Phase 10
affects: ["10", "11"]
tech-stack:
  added: []
  patterns: [observed cursor reconciliation, staged development digest, target-specific evidence]
key-files:
  created:
    - apps/desktop/e2e/desktop-continuity.e2e.ts
    - apps/desktop/e2e/support/desktop-continuity.ts
    - apps/desktop/scripts/desktop-evidence.mjs
    - apps/desktop/src/main/desktop-continuity.test.ts
    - apps/desktop/src/main/desktop-evidence.test.ts
    - docs/workzone/desktop-hardening.md
  modified:
    - apps/api/src/checkout-trace.int.test.ts
    - apps/api/src/modules/work-session/checkout-conflict.int.test.ts
    - apps/desktop/scripts/packaged-workspace.mjs
    - apps/desktop/src/main/workspace-package.test.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - docs/STATUS.md
    - packages/contracts/src/desktop-operations.ts
key-decisions:
  - Keep the recording peer outside the application and reserve native verification for a protected observer.
  - Preserve identity and authorization checks on project creation and checkout selection.
  - Separate first failures and retries from qualification on new inputs.
requirements: [RUNTIME-05, RUNTIME-08, RUNTIME-10, DESK-01, DESK-02, DESK-04, DESK-05]
requirements-completed: []
actuals:
  tokens: 32788
  tasks: 2
  commits: 0
duration: 68min
completed: "2026-12-15"
status: complete
verification: pending-native-and-combined
---

# Phase 09 Plan 37 — Desktop continuity summary

A signed recording peer retained its original checkout and waiting approval across desktop relaunch. Two authorized prompts completed once each. The withdrawn author's queued request failed without dispatch. The owner then revoked the device. Both Claude Code and Codex used synthetic recording adapters. All seven requirements retain independent gates.

## Inputs and scope

- Reviewed non-Git input graph `0297d8fc07a853086b6d0a6d15d0411b455cd0f5a94164e629a3cca5dfaf53b0`.
- The integration owner supplied the checked Redis readiness fixture `apps/api/src/testing.ts` at `e50bc5b3ea83c1b8471bc25105ac328373ac1e1410c794ac7aebbdf214ed418a`. It was measured separately and excluded from the donor.
- Thirteen sorted relative path, NUL, raw bytes, NUL entries give SHA-256 `a66d7283567ce95a2718ff0505459607102a435a940f897e719e7b7dc0376468`.
- The per-file SHA-256 manifest hashes to `535bb11ae7e32d624a6c612a074272546e2ca173526e4971145c11b8b33baa5e`. This summary is separate.
- Precondition checked against the Phase 8 signed-device fixtures, cutover record, upgrade documentation and service handoff. A compatible frame format cannot restore an old credential. The earlier Linux installer stopped at exit 78 without a qualified protected store. No subsequent service enrollment was inferred.

## Task 1 — Continuity and denial

The API test uses the real signed flow, PostgreSQL, Redis, Git, the local management channel and supervisory adoption. An alias hits the physical lease and a simultaneous second copy choice returns 409. The original commit remains the base after a new commit. Duplicate injected power events yield one park and one reconciliation. The test distinguishes the zero cursor of a pending checkout from the two active inventory entries. It awaits the current hub's completed reconciliation and observes the two committed command outcomes separately from the queue denial.

The ordinary development shell starts from the project picker in a private profile. The selected mode is Plan only. The peer and API survive the shell's real exit and restart. The test reopens the original session, confirms the approval, exercises the decision and rejects later delivery after revocation. The reporter retains bounded numeric stages. No test adapter, debugger or launch option was added to a signed application.

## Task 2 — Evidence and receiving contracts

The fixed inventory has 190 required results across the seven requirements, including distinct refusals. The comparator checks reviewed inputs, class, architecture, binary set, authorization and unique evidence reference. It retains ordered attempts, first failure, retries and skips. Matching reports can reach independent review only. The separate installed path calls the existing native observer, compares the OS and API observations and refuses absent production inputs. The [handoff](../../../docs/workzone/desktop-hardening.md) records Phase 10 boundaries and pending Phase 11 responsibilities. Project status only gained a focused append.

## TDD Gate Compliance

| Step | Observation |
| --- | --- |
| Initial checks | No continuity unit file. The real baseline passed 40 of 43 in 71.99 s. Three successful cross-owner starts now required explicit host consent. |
| Continuity regression | Four failed and seven passed in 1.91 s before the helper and entry existed. The focused recording test initially failed the Codex selection, one passed and four filtered in 18.02 s. |
| Integration corrections | Fixture grants restored the positive paths. Runtime alias refusals distinguished delivered commands from server refusals. An additional signed enrollment exhausted the owner's rate budget. A fresh disposable stack per enrollment kept the real budget unchanged. One intermediate run reached a Redis port unavailable from the host and skipped 17 cases. The checked readiness fixture resolved that setup failure. |
| Ordered queue | One of 44 failed after usage and two receipts committed ahead of the queue denial. The test now awaits both receipts and the exact rejected row, retaining the timeout and assertions. |
| Tracer before expansion | 3/3 unit checks in 139 ms and 44/44 real integration checks in 98.60 s. The automatic rerun passed 3/3 in 120 ms and 44/44 in 102.14 s. No selected case skipped. |
| Launcher | Two failed and nine passed before development entry isolation. One failed and eleven passed when compiled desktop changes left the development digest unchanged. Measuring staged output then passed 12/12 in 2.94 s. |
| Development UI | Attempts 1 and 2 stopped at Start and after its click, stages 9 and 91. The member-operation regression failed once with 59 passing. After adding the two typed requests, 60/60 passed in 2.78 s. Attempt 3 passed in 53.253 s. On the final build the separate repeat passed in 55.655 s. |
| Evidence | 29 existing checks passed in 2.51 s. Seven failed before the comparator existed. Then 36/36 passed. Separating service payloads from desktop and transition images reproduced one additional failure. Final run passed 37/37 in 2.37 s. |

All observations concern the inputs for the listed attempt. No intermediate pass qualifies a different release. No commits, central ledger writes or status transitions were made in the isolated mirror. The coordinator owns the combined checks and Git history.

## Commands and outcomes

Use the pinned Node 24.22.1, pnpm 12.8.1, one worker and the shared admission locks. Commands below are relative to the source root.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/desktop-continuity.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/checkout-trace.int.test.ts apps/api/src/modules/work-session/power-resume.int.test.ts apps/api/src/modules/work-session/checkout-conflict.int.test.ts apps/api/src/modules/work-session/checkout-diff.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/desktop-continuity.test.ts apps/desktop/src/main/workspace-package.test.ts apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/desktop-evidence.test.ts apps/desktop/src/main/installed-upgrade.test.ts apps/desktop/src/main/release-gate.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/agent-channel/work-session-taint.int.test.ts modules/work-session/start.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/folder-reconnect.int.test.ts modules/work-session/usage-receipts.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm --filter @ocw/desktop typecheck
pnpm --filter @ocw/contracts typecheck
pnpm --filter @ocw/api typecheck
node apps/desktop/scripts/desktop-evidence.mjs --inventory
node apps/desktop/scripts/packaged-workspace.mjs --development desktop-continuity.e2e.ts
node apps/desktop/scripts/packaged-workspace.mjs --ordinary --inspect-only
```

- Adapter and inventory group passed 496/496 in 80.35 s. Desktop, shared, CLI and doctor passed 1,072/1,072 before the final additions and 1,082/1,082 over 55 files in 90.87 s on the final sources. The overlapping suites are reported separately.
- The desktop, API and contracts type checks passed. Biome checked 11 source and test files without warnings or errors. The offline Semgrep 1.178.0 scan checked all 13 paths with no matches or errors.
- The adjacent Work Zone selection on this mirror passed 110/113 in 104.98 s. Failures occurred in `work-session-taint.int.test.ts:535`, `bot-dispatch.int.test.ts:140` and `turn-mode.int.test.ts:622`. The adjacent identity selection passed 97/101 across nine matched files in 110.21 s. All four failures were in `standard-workzone.int.test.ts:159,214,246,340`. The inherited positive setup in these cases encounters host consent or an inactive profile before the original scenario. No assertions were removed. Those files are outside this donor. Independent Phase 10 fixes belong to the integration record.

## Private development and inspection evidence

The checked Electron 44.4.5 macOS arm64 archive had SHA-256 `a212eee63ba2f45fd83bd28f77a3e3313a336ad17a4c25adf617942eef5e0e2c` and the isolated development executable matched `e06891704834df56f24489e1f971428161ae17312143624af13736255cc0ab34`. It ran with a synthetic profile and mock keychain. The two final jobs used the same launcher source and tool digests. Each has a different fixture inventory.

| Input or result | SHA-256 |
| --- | --- |
| Launcher source | `4f4fe6bbd13a2dcb0c9eb5c5402daacb2cfc2531d18567a9737224f62c26b5e5` |
| Tools | `5d7a74bb81b970db412af642b5d3e3ae3cf9f2f80a0b6b7c42dfb52260e8017b` |
| Development fixture | `1d6f5be830daffc97c14ed0407dc8a7bc05ae806d7a6a962ee1d1b2268c72e93` |
| Development build | `17716aaf2e92743154b7f4a0356bea4d519f62f29e39d0f33daf5508ee8d102b` |
| Inspection fixture | `408ea6b3aaaa43564650e8c18862d8d1b733b4c6c52150a09767e4d280203e61` |
| Ordinary archive | `54075575f43f76a1c1a6c55705021b5fba82c3861a41314270f6968a3b107898` |
| Ordinary main | `a9ab69599ffda5675ea68dae5a0092584415cd76af31f277c28ad5a09b4f69cb` |
| Ordinary renderer | `c035c8fa14fcc42870f69c0062345b439ce0dcc7f5910a877e03fa23b78bcbc2` |
| Ordinary daemon | `7bce828f19cc1f4cceb818fa25432203fe0a201ca02c5437b210dac71d5ae717` |

The final development launch took 64 s including setup and recorded one passing scenario, zero installed observations. The ordinary package inspection took 26 s, verified the archive and ran zero UI tests. Existing compilation notices concerned CommonJS `import.meta`, output size and the pinned workspace deploy mode. No signing or hardened application launch was requested.

## Deviations and threat flags

- **Rule 1.** Positive project grants in the two checkout fixtures now identify the authorizing host owner, project, runtime and mode. Async assertions wait for the actual committed events. Consent and refusal tests continue to run.
- **Rule 2.** The API and development fixtures share a test-only continuity comparator, isolated from production API and UI modules. The launcher gained a private, single-spec development entry and corresponding parser and build-digest checks. The ordinary and proof entries refuse this spec. Hardened release fuses stay intact.
- **Rule 3.** The new picker exercise exposed missing desktop operations. The coordinator approved the exact two additional typed member operations and their transport test. Existing server policy, device scope and active-viewer checks remain authoritative.

| Flag | File | Boundary and test |
| --- | --- | --- |
| threat_flag: IPC | `packages/contracts/src/desktop-operations.ts` | The registered-project creation branch and existing checkout decision are now available through the signed-in workspace request schema. Unknown fields, foreign viewer, invalid choice, stale replies and draft substitution are exercised in `workspace-transport.test.ts`. No new server endpoint was added. |

## Deferred verification

An additional exploratory local fixture withdrew the running author's permission as well as that author's queued intent. A usage receipt arrived while prompt disposition remained unsettled in the observation interval. The supported continuity case retains a still-authorized running owner and withdraws only the queued member. The running-author removal case needs separate production ownership and review.

The coordinator retains the current web profile run, exact combined `pnpm guard`, `pnpm typecheck` and `pnpm verify` gates and independent browser and Phase 10 records. The prior 09-16 browser result belongs to its own source. No external CI, provider request, publication, real credential, system event or service change occurred here.

Pending human qualification covers native IPC and storage, foreground focus, physical sleep and wake, process containment, supervised Windows writer availability, native service targets, provider approval, protected publisher identities, signed releases, initial migration, signed upgrade and six rollback journeys. Only an eligible protected runner may use the installed observer. Production trust and the native driver were unavailable. No fixture was accepted as native evidence.

## Self-Check: PASSED

The thirteen listed files, their digests, the excluded fixture, documentation links, focused receipts, package inventory and evidence classes were checked. No newly introduced unfinished source stubs were found. Independent adjacent failures and unrun qualifications remain open.
