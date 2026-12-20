---
phase: 09-desktop-shell-and-adapter-hardening
plan: "35"
subsystem: desktop
tags: [installed-upgrade, recovery, native-observer, release-proof]
requires:
  - phase: 09-29
    provides: External observation of installed resources, fuses, processes and API outcomes
  - phase: 09-30
    provides: Independent production release verification
  - phase: 09-31
    provides: Mac publisher and detached swap verification
  - phase: 09-32
    provides: Windows publisher and installer verification
  - phase: 09-33
    provides: Linux package verification
  - phase: 09-34
    provides: Selected cache validation and owner-bound idle restart
provides:
  - Paired predecessor and successor inventory and process observations
  - Separate synthetic, signed, recovery, migration and manual evidence boundaries
affects: [09-36, 09-37]
tech-stack:
  added: []
  patterns: [external native observation, disposable profiles, in-process receipt verification]
key-files:
  created:
    - apps/desktop/e2e/installed-upgrade.e2e.ts
    - apps/desktop/e2e/support/installed-profile.ts
    - apps/desktop/scripts/installed-recovery.mjs
    - apps/desktop/scripts/installed-upgrade.mjs
    - apps/desktop/src/main/installed-recovery.test.ts
    - apps/desktop/src/main/installed-upgrade.test.ts
  modified:
    - apps/desktop/scripts/native-observer.mjs
    - apps/desktop/src/main/native-observer.test.ts
key-decisions:
  - Require independent immutable artifact inventories for each endpoint of a transition.
  - Keep only the protected runner's live receipt valid for the release gate.
  - Reopen the predecessor and remeasure its image before retrying each failure.
requirements: [DESK-04, DESK-02, DESK-01, DESK-05]
requirements-completed: []
actuals:
  tokens: 16727
  tasks: 2
  commits: 0
duration: 16min
completed: "2026-12-15"
status: complete
scope: implementation
verification: pending-native-upgrade
---

# Phase 09 Plan 35: Observe an installed upgrade and recovery

The driver compares the approved release inputs with the two installed application images, their live processes and their API outcomes. The recovery driver also requires a usable predecessor and a successful retry with the same registration. Ordinary runs exercise inert files and always report zero installations.

## Tested revision

The isolated source was graph-0934 at SHA-256 `0d272957c49a9690efe878beb20cb655473900c1cd01cc56205b3b7eb2ffbf81`. The eight files listed above have aggregate SHA-256 `688d8d22c55e0e2fd826597aaed7e3051c39e37e1f44ad218f298079043ca721` over sorted relative names, NUL, raw contents and NUL. The per-file manifest SHA-256 is `affec2d41d07171fae7736740c92ee1dbc953f0d82cbd0af19f085ebcd422711`. Both exclude this summary. The actuals estimate uses 66,905 unified-diff characters divided by four and rounded up.

## Implementation

1. The installed driver verifies the reviewed release, target and publisher inputs and inspects both package trees. The external observer checks the measured executables and archives before and after each live sample. It reads the packaged fuse settings, including the Node environment, inspector and RunAsNode entries. The driver correlates the OS account and installation, ordinary launch, local documents, keyring access, tray, shortcut, enrolled device, project, session, registration, one queued intent and one writer. A held idle quit must precede replacement. The new process and daemon must agree with a fresh API result showing exactly one completion.
2. The recovery driver checks the failure point and image, then measures a reopened predecessor before retry. Each protected failure row requires a separate disposable machine and account. An interrupted transfer, rejected publisher, busy owner or unwritable destination retains the predecessor. A failed second rename or unconfirmed first start requires rollback. The latter must identify the attempted successor archive. The dry fixtures actually move and reopen disposable files. Busy state, destination permissions, OS facilities and registrations are modeled. The controller tests cover the real waiting, preparation refusal and manual release actions. No fixture executes an installer or an application.
3. Manual Debian packages, disk images and read-only locations remain separate. The initial ad hoc Mac transition requires manual publisher verification. The synthetic recovery case tracks the old and new registration labels and explicit owner approval separately from retaining an existing registration. Neither case qualifies signed-to-signed continuity.

## Local evidence

The new selections initially contained two existing files each. All named tests were present in the final runs. The overlapping selections below are independent results.

| Selection | Baseline and first failure | Final evidence |
| --- | --- | --- |
| Observer | 7/7 in 483 ms. One failed and seven passed in 556 ms at `native-observer.test.ts:31` when independent inventories were missing. | 8/8 in 529 ms. With package and security tests, 34/34 in 1.49 s. |
| Upgrade | 102/102 in 1.29 s. The missing driver failed ten cases with 102 passing in 1.39 s, including the unchanged file check at `installed-upgrade.test.ts:25`. After the first 112/112, the owner and location checks at lines 114 and 150 produced two failures with 111 passing in 2.25 s. | The tracer gate passed 113/113 in 2.39 s and 2.03 s before recovery work. Final 113/113 in 2.05 s. |
| Recovery | 46/46 in 1.00 s. Nine failed with 51 passing in 1.48 s. After the controller expectation correction, eight still failed with 52 passing in 1.47 s. The initial retry, recovery and migration assertions were at `installed-recovery.test.ts:16,33,48`. | 60/60 in 2.19 s. Two further regressions at lines 81 and 95 failed with 60 passing in 2.50 s. Final 62/62 in 2.20 s. |
| Playwright synthetic spec | The three automatic formats passed in 423 ms. | Five fixture tests in 494 ms including rollback and migration. No browser or desktop launch. |
| Desktop main, shared, CLI and doctor | One worker on the exact eight-file candidate. | 1,051/1,051 across 52 files in 79.80 s. |

The dry drivers exercised three synthetic transitions, twelve retained images, six restorations, eighteen retries, four manual cases and two migration cases. They rejected a native request without a configured runner. No required local case was skipped. Desktop typechecking passed in 2 s. Biome checked all eight files in 18 ms. Offline Semgrep 1.178.0 scanned eight files with zero errors and zero findings. Node syntax checks passed on all three scripts.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/installed-upgrade.test.ts apps/desktop/src/main/app-update.test.ts apps/desktop/src/main/config-store.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/installed-recovery.test.ts apps/desktop/src/main/mac-swap.test.ts apps/desktop/src/main/installed-upgrade.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/native-observer.test.ts apps/desktop/src/main/package-security.test.ts apps/desktop/src/main/security.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm --filter @ocw/desktop typecheck
pnpm --filter @ocw/desktop exec playwright test -c e2e/playwright.config.ts installed-upgrade.e2e.ts --workers 1 --output="$PRIVATE_OUTPUT"
node apps/desktop/scripts/installed-upgrade.mjs --dry-run
node apps/desktop/scripts/installed-recovery.mjs --dry-run
```

## Protected handoff

Call `observeUpgrade(runner)` and `observeRecovery(runner)` from a reviewed protected job. Call `requireUpgrade(receipt, expected)` and `requireRecovery(receipt, expected)` in the same process with the independently reviewed inputs. Each expected object carries platform, architecture (`arch`), format, predecessor and successor. Each release binds version, source revision, publisher digest, exact feed digest, SHA-512 payload, application archive and executable digests. Only the verified in-memory receipt is admissible. A copied or serialized object, local dry result, draft or unserved release cannot supply a pass.

The protected runner supplies `reviewedSources` with the two release and distribution inventories and package reference trees, `verifyPublisher`, a fresh `disposableAccount`, current `installedResources`, OS `launch`, `pairSyntheticProfile`, `queueIntent`, `accessibility` actions and independent `native` and `api` observations. The provider must stay outside the installed process. The driver accepts no feed override, debugger, executable argument, signing input or saved result. Diagnostics reduce to fixed text. Only bounded labels, counters, versions and digests leave the observation boundary.

## Deviations from Plan

- **Rule 2.** The coordinator approved the two observer paths. The existing single release inventory could inspect only one version. The optional transition pair pins distinct, non-overlapping source directories outside the installed resources. Ordinary callers retain the original paths and checks. No new trust source was added.
- **Rule 1.** The original test expected idle after refusal during preparation. The controller intentionally offers the canonical release page. The regression now requires that exact action and still forbids a quit or install.
- The coordinator owns shared planning state, combined verification and commits. This isolated non-Git snapshot contains no commits. Run `pnpm verify` on the exact combined source before any commit.

## Open qualifications

Production release pins, reviewed platform identities, signed predecessor and successor, protected OS and API providers and live canonical feed were unavailable here. Both `--protected-native` commands refuse without those prerequisites. Keep the installed upgrade, six controlled failure and retry rows, real keyring, migration, manual paths and wake checks open for macOS arm64, Windows x64 and Linux x64 as applicable. No native receipt was issued. No account, provider, signing service, real feed, installer, system setting, external CI job or publishing action was used. DESK-04, DESK-02, DESK-01 and DESK-05 remain open for the coordinator's platform review.

## Self-Check: PASSED

Verified the eight source paths, ordered inventory, digests, summary metadata and local test totals. Native qualifications remain separate.
