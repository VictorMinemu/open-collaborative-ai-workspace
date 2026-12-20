---
phase: 09-desktop-shell-and-adapter-hardening
plan: "34"
subsystem: desktop
tags: [updates, release-proof, app-update-hold, supervisor, sleep-wake]
requires:
  - phase: 09-22
    provides: Checked daemon ownership and idle hold for folder restoration
  - phase: 09-28
    provides: Authenticated suspend and resume notifications
  - phase: 09-30
    provides: Canonical signed release verification
  - phase: 09-31
    provides: Mac publisher and staged swap checks
  - phase: 09-32
    provides: Windows publisher and NSIS installation checks
  - phase: 09-33
    provides: Linux release and AppImage publication checks
provides:
  - Exact cache and final file verification for the selected updater
  - A single quit authorization after a matching idle stop or verified absence
affects: [09-35, 09-36, 09-37]
tech-stack:
  added: []
  patterns: [signed release verification, owner-bound holds, quit-only installation]
key-files:
  created: []
  modified:
    - apps/desktop/e2e/update.e2e.ts
    - apps/desktop/src/main/app-update.test.ts
    - apps/desktop/src/main/app-update.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/main/mac-update.test.ts
    - apps/desktop/src/main/mac-update.ts
    - apps/desktop/src/main/platform-updater.test.ts
    - apps/desktop/src/main/platform-updater.ts
    - apps/desktop/src/main/release-proof.test.ts
    - apps/desktop/src/main/release-proof.ts
    - apps/desktop/src/main/supervisor.test.ts
    - apps/desktop/src/main/supervisor.ts
key-decisions:
  - Keep the pinned updater transport and enforce the same signed final file checks on all completed outputs.
  - Keep the hold on its original daemon and enrollment generation through shutdown.
  - Defer automatic installs if the last authenticated owner report is inconclusive or the effective level changes.
requirements: [DESK-04, DESK-02, DESK-05]
requirements-completed: []
actuals:
  tokens: 21132
  tasks: 2
  commits: 0
duration: 18min
completed: "2026-12-15"
status: complete
scope: implementation
verification: pending-native-update
---

# Phase 09 Plan 34: Verified desktop downloads and idle restart

A download becomes ready only when the updater, its selected cache entry, the completion event and the independent signed release agree. Installation consumes one authorization at quit, after the original daemon confirms a matching held stop or the supervisor proves its absence.

## Tested revision

The isolated non-Git input was graph-0933 at SHA-256 `c18a290f1e4da67e99d3476ceed1fb5b26fe93bece4434dbb31680f96ebb8878`. The 12 changed sources above have aggregate SHA-256 `d3000011d1610f1e0db25737a3934f1a5e07d972132d526fee8b53271b0aaede` over sorted relative names, NUL, file contents and NUL. The per-file manifest SHA-256 is `06420561939ca8792d2eb366611bae2def1cdc3a510ddc1bb651b0ebe6a38175`. Both exclude this summary. Actuals use 84,527 characters of unified diff divided by four, rounded up.

## Changes

1. **Download and handoff.** The controller matches the final delivery with the event for a single attempt. A stale preparation cannot approve a retry. The updater confines requests and redirects to the selected GitHub release routes and asset hosts, or the exact unpackaged loopback origin. It disables native automatic download and install, the separate quit-and-install call and runtime feed replacement. It binds the native helper selection, signed file, directory identities and current version to the same updater. Invalid bytes are removed only from the unchanged selected cache entry. It checks identity before shutdown and remeasures the full signed payload at quit, retaining native publisher, stage, rollback and destination checks.
2. **Restart.** The controller binds each hold to the installation generation and instance. It requires an idle held reply for the same id and invalidates stale work on suspend or resume. An automatic quit never drains a busy turn. Unattended restart also rechecks the person's idle time. The supervisor checks the current owner and lease, zero active turns, the exact hold and the latest effective policy for automatic installs. A refused stop releases the owned hold, retains the shell and keeps an adopted runtime under supervision. When installation fails after an explicit restart the controller requests the previous app and records a fixed failure notice even if relaunch fails.
3. **Smoke scope.** The CI-only smoke requires an unpackaged profile and a synthetic loopback feed. It checks for unchanged dummy installations, uses the existing Stop runtime menu for its own fixture and retains the isolated profile on unconfirmed shutdown. The unpackaged transport cannot invoke the installer.

## Verification

All local checks used prepared dependencies, one worker and disposable synthetic fixtures. The two automated selections ran before changes, after their respective tasks and again on the final sources.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/app-update.test.ts apps/desktop/src/main/release-proof.test.ts apps/desktop/src/main/platform-updater.test.ts apps/desktop/src/main/mac-update.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/app-update.test.ts apps/desktop/src/main/supervisor.test.ts apps/desktop/src/main/control-client.test.ts apps/desktop/src/main/mac-swap.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm --filter @ocw/desktop typecheck
```

| Check | Red evidence and baseline | Green evidence |
| --- | --- | --- |
| Download tracer | Baseline 187/187 in 1.77 s. New cases failed 15 with 187 passing in 1.79 s. Original assertions in `app-update.test.ts:308,323,338`, `release-proof.test.ts:105`, `mac-update.test.ts:491` and `platform-updater.test.ts:366,392,407,424,858` covered stale results, parent replacement, selection, routing and native hooks. | 202/202 in 1.56 s. Expanded gate 206/206 in 1.68 s and 1.62 s before task 2. Final 226/226 twice in 1.43 s each. |
| Hold, supervisor and control | Baseline 152/152 in 2.40 s. New ownership and quit checks failed 34 with 142 passing in 2.27 s. The initial conflicts and stale owner assertions were at `app-update.test.ts:339,346,354` and `supervisor.test.ts:303,305,313`. | 176/176 in 1.86 s. Final 184/184 in 1.84 s. |
| Pre-stop and post-stop recovery | 5 failed and 219 passed in 1.59 s. Initial assertions at `app-update.test.ts:394,408` and `platform-updater.test.ts:473`. | 224/224 twice in 1.42 s and 1.41 s before the last policy checks. |
| Owner and policy changes | 5 failed and 179 passed in 1.86 s. `app-update.test.ts:748,946` covered the user's return and a queued request crossing instances. `supervisor.test.ts:332` covered notify, off and unknown at the final owner proof. | Included in the final 184/184. |
| Desktop main and shared, CLI and doctor | 1,017/1,017 across 50 files in 75.47 s before the last timing cases. | 1,023/1,023 across 50 files in 78.49 s. |

These overlapping selections are separate runs. No required test was skipped. Desktop typechecking passed in 2 s. Biome checked 12 files in 54 ms. Offline Semgrep 1.178.0 using the repository rules reported zero errors and zero findings on the 12 files.

## Deviations from Plan

- **Rule 2.** Four approved supporting paths were required. `platform-updater.test.ts` exercises the native adapter interface with synthetic fixtures. `mac-update.ts` and `mac-update.test.ts` expose and test the selected cache entry in main only. `supervisor.ts` rechecks the generation, current authorization and policy at the actual stop and resumes supervision on refusal. The direct Stop and folder restoration commands retain their existing behavior.
- **Rule 1.** The final review caught stale automatic policy, a returning user and a queued request crossing owners. Additional failing tests preceded those corrections.
- The coordinator owns central planning records, combined verification and any commits. This non-Git donor has no changes to global state. Run `pnpm verify` on the exact combined source before any commit.

## Open qualifications

DESK-02, DESK-04 and DESK-05 remain open for platform acceptance. The local fixtures model completed fresh, resumed, reconstructed and cached bytes. Differential transport stays disabled. No real download, signing service, key provisioning, provider, installer, native app or CI job was used. Keep `pnpm --filter @ocw/desktop test:update` on its approved isolated CI-only route as a non-installing smoke. Browser and host sleep, real publisher and redirect behavior, installed predecessor upgrades, restart or rollback, pairing continuity and retention of active work require separate native evidence.

## Self-Check: PASSED

The sorted source inventory, aggregate, per-file hashes, summary metadata and local counts were rechecked. Outstanding platform qualifications are listed above.
