---
phase: 09-desktop-shell-and-adapter-hardening
plan: "21"
subsystem: desktop
tags: [desktop, lifecycle, ipc, local-runtime]
requires:
  - phase: "09-07"
    provides: Protected startup, revocation and recovery states
  - phase: "09-20"
    provides: Authenticated management and a native per-installation lease
provides:
  - Reattachment to a verified supervised instance with bounded monitoring
  - One lifecycle projection and explicit instance-bound Stop
  - An ordinary package scenario for two shell restarts and a separate daemon crash
affects: ["09-22", "09-26"]
tech-stack:
  added: []
  patterns: [native installation lease, protected status proof, private launch receipt]
key-files:
  created:
    - apps/desktop/e2e/daemon-adoption.e2e.ts
  modified:
    - apps/desktop/e2e/support/local-folders.ts
    - apps/desktop/scripts/packaged-workspace.mjs
    - apps/desktop/src/main/control-client.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/main/pidfile.test.ts
    - apps/desktop/src/main/pidfile.ts
    - apps/desktop/src/main/supervisor.test.ts
    - apps/desktop/src/main/supervisor.ts
    - apps/desktop/src/main/workspace-package.test.ts
    - apps/desktop/src/shared/ipc.test.ts
    - apps/desktop/src/shared/ipc.ts
    - apps/desktop/src/shared/runtime-state.test.ts
    - apps/desktop/src/shared/runtime-state.ts
    - apps/desktop/src/shared/status.ts
    - apps/local-runtime/src/daemon.ts
key-decisions:
  - "A live or ambiguous process record vetoes startup. Adoption requires fresh proof and matching ownership metadata."
  - "Ordinary quit releases shell resources only. A deliberate stop must establish exit and release of the kernel lease."
  - "The update hold must still be idle and belong to the same instance immediately before shutdown."
requirements: ["DESK-02", "DESK-05"]
requirements-completed: []
actuals:
  tokens: 30503
  tasks: 2
  commits: 0
duration: 30min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 21 · Reopen the desktop without interrupting local work

**The returning desktop verifies the original daemon before taking control. A scripted prompt remained active across detachment and finished exactly once on the same PID.**

## Revision and scope

The isolated non-Git source was graph-0920 at SHA-256 `92346a1ee0e810499387193b9713401568c39a62fb19e7431b328f9d727fe393`. The 16 files listed above have SHA-256 `0087cc5b8a130497839767f5ad47ec3b837fe6535806c557e40424befe25b6a2` over sorted relative names, NUL, raw bytes and NUL. The summary is separate. The actual token count uses 122,009 characters of unified diff divided by four and rounded up. Darwin arm64 ran Node 24.22.1 and pnpm 12.8.1.

1. **Adoption and supervision.** The shell correlates its private launch receipt with a fresh management proof, the current installation and credential generation, device and signing generation, exact app version, protocol, supervised role and independent PID liveness. The opaque launch UUID carries no authority. The daemon removes it from its environment during initialization. A short native reservation and live launcher receipt serialize competing starts. The daemon takes its own native lease before any startup sweep. A locked store, uncertain status, live legacy record or separate owner cannot initiate a replacement. A shell detaches its listeners and folder channel on ordinary quit. The returning monitor backs off after confirmed death.
2. **Status and stopping.** Tray, onboarding and workspace share a projection that clears connection, project, session and account fields on proof loss. Stop and Pause target the instance that owned the menu, cancel pending retries and issue one authenticated graceful shutdown. Exit and native lease retirement must both succeed. There is no signal fallback. A deliberate Start remains available. Reconnecting to the same enrollment preserves the current turn. A promoted enrollment can retire only its identified predecessor. An update or move rechecks the exact held, idle instance. A normal quit with a staged download leaves work running.

## Verification

Each Vitest command used `pnpm exec vitest run --project unit --maxWorkers 1` and the selections below, serialized through the shared local slot. Selections overlap. The final automated selections had zero skips. Timings exclude time in the queue.

| Selection | Result | Time |
| --- | --- | --- |
| Original five desktop files from the two plan selections | 102/102 | 2.51 s |
| First adoption regression | 29 failures in 45 cases | 2.96 s |
| First real detached tracer and immediate repeat | 47/47 on both runs | 5.81 s and 2.93 s |
| Stale reports and install checks with shared IPC | 14 failures in 134 cases | 1.78 s |
| Revocation, promotion and stale menu or receipt regressions | 1, 3 and 2 failures respectively | 1.53 s, 3.52 s and 3.43 s |
| `apps/desktop/src/main/{supervisor,pidfile,control-client}.test.ts` | 63/63 twice on the frozen inputs | 3.68 s and 3.12 s |
| `apps/desktop/src/shared/runtime-state.test.ts apps/desktop/src/main/{supervisor,app-update}.test.ts` | 100/100 | 1.66 s |
| `apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/{cli,doctor}.test.ts` | 771/771 in 42 files | 95.87 s |

The original supervisor spawned on the survivor assertion in `supervisor.test.ts`. The old projection accepted a stale external report in `ipc.test.ts` and `runtime-state.test.ts`. The new tests exercise real local proof, a missing response, mismatched identities, competing owners, partial startup, PID reuse, delayed replies, lock and generation changes, duplicate Stop, failed retirement and stale update holds. The detached test uses the production daemon with a synthetic control handoff, its local scripted adapter and a held plan-mode prompt. Checks cover the same PID and turn count before release, a single successful completion, retained native lease and unchanged synthetic intent, browser, shim, checkout and folder markers. This is a local adapter observation. The installed shell and a live cloud turn remain separate acceptance gates.

The desktop, contracts and local runtime passed `pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck` followed by `pnpm run typecheck:e2e` in 14 s. Biome checked 16 files with zero errors or warnings and three inherited string-template suggestions. Semgrep 1.178.0 checked all 16 files against the local rules with zero findings or errors. The changed-line scan found no stubs or skips. Control helper source and service pins stayed at SHA-256 `d3263386d19fec73b5952b57b8417c8a219e4ca7c6ea338e743f2028766216af` and `f63c02256c4ab1bd30117dd6cf694ed33ec5c5508aa30385a8ec26bdc27f7f2d`.

## Deviations and integration

- **Rule 2, required identity and lifecycle checks.** The coordinator approved `daemon.ts` for private status metadata and launch correlation, `control-client.ts` for typed endpoint results and `ipc.ts` for additional status labels. The service output, public protocol and renderer authority are unchanged. The matching assertion in `ipc.test.ts` now refuses stale external data.
- **Rule 3, fixture compatibility.** Removing command-name reaping exposed a stale import in the folder fixture. Its interruption check now verifies the exact packaged standalone command and entry, parent PID and matching launch receipt. The regular package runner initially rejected the adoption basename. The runner now registers it only for the ordinary entry. Its test exercises the real argument checks and stops before any build or machine lock. `pnpm --filter @ocw/desktop exec playwright test -c e2e/playwright.config.ts e2e/daemon-adoption.e2e.ts --list --workers=1` discovered exactly one test in one file.
- **Execution boundary.** The coordinator owns the machine slot, integrated verification, planning state and commits. No Git metadata, credential store, service configuration, native installation, external CI or publication was used here. The joined graph still requires `pnpm verify` before any commit.

## Open gates

**Packaged acceptance is pending.** In the joined graph the coordinator retained both protected viewer entries and limited the adoption scenario to the ordinary launcher. The coordinator will run `pnpm --filter @ocw/desktop exec node scripts/packaged-workspace.mjs --ordinary daemon-adoption.e2e.ts` with verified local archives and a private temporary root. It covers window closure, ordinary quit and relaunch, shell crash and relaunch, deliberate Stop, a new direct child, crash recovery and no restart on wake. Native installed results, real account qualification, tray inspection and orphan checks are open here. macOS uses the mock keychain. Linux needs a disposable protected keyring and explicit disposable-account selection. The package crash fixture refuses Windows until native process identity can be verified. No Windows, Linux, release signing or external provider qualification is claimed. Restoring descriptor 3 after adoption remains in 09-22. The historical smoke scenario's quit and CLI assumptions remain in 09-26.

## Self-Check: PASSED

The 16 paths in the parsed summary matched the frozen manifest, individual file hashes and aggregate hash. Local red and green counts, changed character count, helper and service pins, Biome and Semgrep results were rechecked. Packaged and native account checks remain open.
