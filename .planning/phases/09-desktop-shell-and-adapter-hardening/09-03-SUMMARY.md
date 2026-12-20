---
phase: 09-desktop-shell-and-adapter-hardening
plan: "03"
subsystem: local-runtime
tags: [permissions, codex, claude-code, offline-qualification]
requires:
  - phase: "09-01"
    provides: Checkout authorization and runtime ownership across reconnects
provides:
  - Captured adapter permissions across equal and lower turn ceilings
  - Denial of contradictory permission reports and stale tool callbacks
  - An open qualification register for native platforms and provider scope
affects: ["09-08", "09-37"]
tech-stack:
  added: []
  patterns: [per-turn permission ceilings, synthetic SDK queries, JSON-RPC fixture replay]
key-files:
  created:
    - docs/workzone/adapter-qualification.md
  modified:
    - apps/local-runtime/src/claude/claude-runtime.ts
    - apps/local-runtime/src/claude/claude-runtime.test.ts
    - apps/local-runtime/src/codex/codex-runtime.ts
    - apps/local-runtime/src/codex/codex-runtime.test.ts
    - apps/local-runtime/src/codex/mode-policy.ts
    - apps/local-runtime/src/codex/mode-policy.test.ts
    - .planning/REQUIREMENTS.md
    - packages/contracts/src/runtime-controls/inventory-doc.test.ts
key-decisions:
  - "Preserve an authorized downgrade if another option in the same settings change fails."
  - "Apply the author's ceiling at thread resume and validate each complete native policy."
  - "Keep native account eligibility and distribution review separate from offline evidence."
requirements: ["RUNTIME-05"]
requirements-completed: []
actuals:
  tokens: 17418
  tasks: 3
  commits: 0
duration: 15min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 03: Adapter permission ceilings

A lower author ceiling now applies before either adapter resumes the session. A denied mode change cannot leave a more privileged default for the next turn.

## Work completed

1. Claude Code checks the current query, its abort controller, the session, the running prompt and the live device opt-in for elevated tool access. A retired query loses both tool callbacks. A failed unrelated setting preserves the requested downgrade. The adapter rejects native mode inputs, checks init and status readback, emits the common mode, and rechecks the gate after the old process closes. The offline SDK 0.3.282 harness covers 15 equal or lower ceilings per simulated Claude Code version, 2.1.287 and 2.1.332.
2. Codex sets the reviewer, approval policy and sandbox on start, resume and every turn. A capped steer queues separately when the current turn is more privileged. Native compaction restarts with a restricted policy when needed. Readback is validated against the last policy sent, including after a capped turn ends. Inconsistent combinations, network widening, foreign roots and unsafe private folder settings fail closed. An unexpected report before the turn id arrives also interrupts the turn. The adapter rechecks local opt-in immediately before issuing privileged requests. The two offline peers cover 15 ceilings each.
3. Only the RUNTIME-05 checkbox and trace note changed in the requirements register. [Adapter qualification](../../../docs/workzone/adapter-qualification.md) distinguishes the audited ADR-0012 exception from unauthorized elevation, the ADR-0034 SDK distribution decision from CLI distribution, and individual access from pooled or mediated subscriptions. Every provider row remains open. Native Auto and Full access remain unverified.

## Verification

Each unit group used `pnpm exec vitest run --project unit --maxWorkers 1` with the listed file arguments. Counts overlap across groups. The final two disjoint groups passed 743 distinct tests in nine files, with no skips.

| Group | Arguments | Final result |
| --- | --- | --- |
| Claude tracer | `apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/claude/mapper.test.ts` | 247 passed in 4.52 s, repeated 247 in 3.72 s before expansion |
| Codex | `apps/local-runtime/src/codex/codex-runtime.test.ts apps/local-runtime/src/codex/mode-policy.test.ts apps/local-runtime/src/codex/mapper.test.ts apps/local-runtime/src/codex/folder-isolation.test.ts` | 269 passed in 3.79 s |
| Inventory | `packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts apps/local-runtime/src/codex/mode-policy.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts` | 262 passed in 3.93 s |
| Wave | `apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts` | 441 passed in 53.72 s |
| Remaining distinct files | `apps/local-runtime/src/claude/claude-runtime.test.ts apps/local-runtime/src/claude/mapper.test.ts apps/local-runtime/src/codex/mode-policy.test.ts apps/local-runtime/src/codex/mapper.test.ts apps/local-runtime/src/codex/folder-isolation.test.ts` | 302 passed in 4.46 s |

### Reproduced failures

- Claude initially failed 24 of 243 tests in 3.63 s. Expanded coverage failed 28 of 247 in 4.17 s. Assertions caught a native bypass name in the normalized event, retired queries still allowing tools and a stale higher ceiling after a rejected patch.
- Codex initially failed 40 of 257 in 3.90 s. Expanded coverage failed 48 of 265 in 3.96 s. A restricted wake sent the higher configured policy before the turn override. Other cases admitted stale and contradictory policy reports. The first strict implementation exposed three incompatible replay assumptions, with 262 of 265 passing in 49.09 s. Correcting the replay harness and adding two raw denial checks produced 267 passes in 4.50 s. Two more regressions then failed among 269 in 4.30 s when a rejected context window retained elevated authority. The final run passed both.
- Inventory coverage failed 2 of 262 in 4.60 s on the outdated absolute prohibition and missing qualification record.
- The first wave passed 430 of 439 in 50.38 s. Nine updater tests refused to create a scratch home under the real user's home. The repeat used a verified owner-only OS temporary directory outside the home, removed after the run. No production or test guard changed.

The local runtime typecheck initially reported pending 08-14 pair fixture types. The final `pnpm --filter @ocw/local-runtime typecheck` and `pnpm --filter @ocw/contracts typecheck` passed under the shared compiler lock. Biome passed the seven TypeScript files with 13 pre-existing informational template suggestions in the Claude test file. Offline Semgrep 1.178.0 scanned all seven with the repository rules, zero errors and zero findings.

## Deviations from Plan

- **Rule 1. Historical replay and permission enforcement.** The original 0.160.0 plan response selects an automatic reviewer. A synthetic 0.172.0 session-settle recording omits the reviewer. Both unmodified responses are now explicit denials. A separate positive replay at the floor simulates only the acknowledgement of the requested human reviewer. The two browser replays use their recorded read-only plan policy. All source recordings remain unchanged. A protected rehearsal must independently confirm actual native compatibility.
- **Rule 2. Compaction and early readback.** Compaction lacks policy override fields. The existing resume path first restores the restricted policy. A denied report before a turn id is available stays denied through the reply.
- The coordinator owns joined verification, `pnpm verify`, Git and shared GSD state. This isolated non-Git execution created zero commits. The coordinator will run the joined PostgreSQL group after 09-02 and 09-03 freeze. No result from that group is claimed here.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/agent-channel/work-session-taint.int.test.ts modules/work-session/start.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/folder-reconnect.int.test.ts modules/work-session/usage-receipts.int.test.ts
```

## Evidence limits

All peers and profiles were local. No provider calls, actual CLI execution, account verification, binary installation, real platform qualification or publication took place. Terms revisions and approval references remain unreviewed. The owner must validate the eligible product and distribution scope independently before a protected rehearsal. RUNTIME-05 remains partial.

The source digest is `6555115b5ee497147006764e2fc61143100213102d8c29e0da698728a5e97a43` over the nine sorted relative paths, each followed by NUL, file bytes and NUL. The summary is excluded. The 69,672-character unified diff against the captured plan input gives the token estimate above.

## Self-Check: PASSED

All nine source paths and this summary exist. The register diff contains exactly two RUNTIME-05 lines. The digest matched after the final unit runs. No new stub or disabled-test markers were found. The six passing selections above were checked against the private run records.
