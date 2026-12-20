---
phase: 10-worksession-core
plan: "27"
status: complete
subsystem: work-zone
tags: [continuity, recovery, presence, history, permissions]
requires:
  - phase: 10-26
    provides: Reviewed session routes, admission controls and upgrade proof
provides:
  - Signed execution and controller continuity checks for two adapters
  - Joint browser, database and local verification evidence
  - Recovery and archive decision and downstream client contract
affects: [11-01, 12-01, 12-02]
tech-stack:
  added: []
  patterns: [per-attempt replay, decision refresh, isolated fixture device]
key-files:
  created:
    - apps/api/src/modules/work-session/continuity.int.test.ts
    - e2e/tests/work-zone-continuity.spec.ts
    - docs/adr/0089-work-session-recovery-and-retention.md
    - docs/workzone/session-core.md
  modified:
    - e2e/support/work-zone-device.ts
    - e2e/support/work-zone-device.test.ts
requirements: [WZ-01, WZ-03, WZ-04, WZ-05, WZ-06, WZ-08, WZ-09, WZ-10, WZ-11, WZ-12, WZ-13, WZ-14, WZ-15, WZ-16]
requirements-completed: []
completed: 2026-12-17
actuals:
  tasks: 2
  commits: 0
---

# Phase 10 Plan 27 · Recover one authorized session

Two people queued work on one signed fixture host and recovered the same session after a reconnect. They could read the authorized history after archival. The second scenario changed a role while the session was open and checked that the client removed the affected actions. The server tests compared the recorded attempts and usage with each payer's ledger.

Use the [session core contract](../../../docs/workzone/session-core.md) for admissions, reconnect and visibility. [ADR-0089](../../../docs/adr/0089-work-session-recovery-and-retention.md) describes recovery and retention. The client must keep the original operation ID when the outcome of creating a session is uncertain. A controller can follow and edit the queue only while its current grants permit it.

## Local verification on 17 December

| Selection | Result |
| --- | --- |
| Continuity and recovery, PostgreSQL and Redis, one worker | 15 passed, repeated after the final fixture changes |
| Device helper selection | 23 passed |
| Unit selection including the signed device fixture | 838 passed |
| Web live session controls | 22 passed |
| Related integration selections | 245 passed across 18 files |
| API and browser TypeScript | Passed |
| Six browser specs, both layouts | 16 application cases, three setups and 2,242 assertions, all passed |
| Local `pnpm verify` | Passed, 25,718 tests and nine skips in 2,370 passing files and one skipped file |

The combined run finished at 16:59 UTC. It executed lint, guard, all 14 typecheck tasks and Vitest. Lint reported 37 warnings. Guard included the 1,207-license inventory, code ownership and field checks. The focused selections and the 16 browser cases passed without skips. The full log remained private. Its SHA-256 was `32127d1b65822befc620543b2d911ac7226d2166ec51806ace1105cf51aae3a5`.

## Reproduction

Use Node 24.22.1, pnpm 12.8.1 and a fresh isolated local project on OrbStack. Run the selections from the root. Keep generated reports in a private directory. Reuse the checked production web build between groups and allow each stack to finish teardown. The groups keep enrollment within the ten-start pairing allowance. No group changes the allowance.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/continuity.int.test.ts apps/api/src/modules/work-session/recovery.int.test.ts
pnpm exec vitest run --project unit e2e/support/work-zone-device.test.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-continuity.spec.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-history.spec.ts e2e/tests/work-zone-host-consent.spec.ts e2e/tests/work-zone-rights.spec.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-presence.spec.ts e2e/tests/work-zone-replay.spec.ts
pnpm verify
```

The browser runner used one worker and zero retries. All three groups used the same 7,058 inputs, SHA-256 `9a7b90a72857e72919716d9e923f8c5e417e848d80572d9e29ea2f854d82cff3`, and the same web build identifier, SHA-256 `c4215fa9cdb5c590a873b851000eeeac08fa349270fdaab0bcf1973ec659660d`.

| Browser group | Cases including setup | Assertions | Seconds | Report SHA-256 |
| --- | ---: | ---: | ---: | --- |
| Continuity | 5 | 843 | 86.039 | `32a126da2cde9b2c0f7aabd6d126851b339e948fae15d65e762b61b0fb48cbd0` |
| History, host consent and rights | 7 | 695 | 160.080 | `62b0ff4aae02905bfc85296359d0f3aa81d28de018c9efdb0a729b684cb26b68` |
| Presence and replay | 7 | 704 | 149.905 | `ca82d7fde2dd5358c7a8e4290dd2e05001de794c6b3a5cfbb1a1263216ce0849` |

## Findings and limits

Earlier verification uncovered failures in provider restart, host grants, audience reads, event ordering and the migration fixture. The corrected selections passed 31, 27, 28 plus 34, 23 and 20 cases respectively. The combined verification ran after those changes. One separate browser attempt stopped at the desktop consent reload. The API recorded two successful reads for that operation eight milliseconds apart. A fresh run of the entire three-spec group on unchanged inputs passed. The old failure is retained separately. The timing alone does not identify the cause.

The host used deterministic Claude Code and Codex adapters. Neither vendor was contacted for this proof. Physical sleep, wake and application restart still require their own observation. The phase handoff covers the tested local configuration. Later UI and artifact revisions require a separate combined run.
