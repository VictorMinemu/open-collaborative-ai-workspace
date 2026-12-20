---
phase: 09-desktop-shell-and-adapter-hardening
plan: "36"
subsystem: desktop
tags: [release-workflow, private-transfer, signed-update, installed-qualification]
requires:
  - phase: 09-29
    provides: Independent native package and live observation boundaries
  - phase: 09-30
    provides: Platform-specific release layout, digest requests and verification
  - phase: 09-31
    provides: Protected Developer ID packaging and macOS update verification
  - phase: 09-32
    provides: Authenticode publisher, helper and NSIS checks
  - phase: 09-33
    provides: Linux signed AppImage and Debian package checks
  - phase: 09-35
    provides: Separate live upgrade and recovery observers and dry drivers
provides:
  - A protected stable-tag workflow with independent final draft verification
  - A protected installed transition matrix with separate read-only review
affects: [09-37]
tech-stack:
  added: []
  patterns: [target-bound private transfer, non-exportable signing, live receipt validation]
key-files:
  created:
    - apps/desktop/scripts/release-gate.mjs
    - apps/desktop/src/main/release-gate.test.ts
    - docs/workzone/desktop-release-qualification.md
  modified:
    - .github/workflows/release.yml
    - apps/desktop/scripts/check-package.mjs
    - apps/desktop/scripts/installed-upgrade.mjs
    - apps/desktop/scripts/package.mjs
key-decisions:
  - Keep the existing triggers and restrict release writing to the protected publication job.
  - Verify the downloaded draft against independently authenticated inputs before promotion.
  - Require the served stable release and distinct live observation of each target and recovery.
requirements: [DESK-04]
requirements-completed: []
actuals:
  tokens: 20225
  tasks: 2
  commits: 0
duration: 20min
completed: "2026-12-15"
status: complete
scope: implementation
verification: pending-protected-release
---

# Phase 9 Plan 36: Protected desktop release and installed qualification

The release workflow now separates ordinary builds, signer access, private artifact transfer, publication and live installed review. Missing production inputs block protected execution. No signed build, installation or release was attempted.

## Completed tasks

1. **Protected delivery.** The existing pull request, tag and dispatch filters remain in place. Ordinary jobs use the checked public Node archive pin and have read-only permissions. Protected jobs require their own provisioned archive set. The native package path checks the standalone runtime, license, external tree, archive, fuses, sealed companions and publisher. After platform-specific packaging it requests the signed manifest and Linux sidecars through the protected signer. The runtime inspector rechecks the final proof before running any daemon. The release writer checks each immutable private delivery against the exact source, workflow, attempt and target, stages only the allowed files and checks the entire downloaded draft before the existing Latest decision.
2. **Installed qualification.** The prepublication checks remain dry. After publication, only the exact immutable release served as stable Latest is eligible. The isolated native rows require authenticated predecessor and successor inventories, canonical delivery and a protected observer. One successful transition and six recovery journeys must use seven different machines and OS accounts. Existing checks require held shutdown, real process replacement, protected identity, a single daemon and completion of one queued action. Both live receipts must validate in the issuing process. An independent reviewer checks the three private job attestations. A missing, failed or skipped target cannot qualify. The operating guide separates manual installation and first migration from signed upgrade evidence.

## Local evidence

All commands used preinstalled workspace pins and one worker. The selections overlap. No required local test was skipped.

| Selection | Baseline and failing assertion | Passing result |
| --- | --- | --- |
| Build, inspection and release gate | 60/60 before the new test. Ten failed with 60 passing in 5.92 s, including permissions at line 57, native staging at 85 and draft checks at 109 of the initial gate test. | The tracer passed 70/70 in 7.25 s and 6.48 s before expanding. Final 78/78 in 6.60 s. |
| Installed and recovery gate | 37/37 before expansion. Seven failed with 37 passing in 3.34 s, including availability at lines 278 and 309, account reuse at 332 and receipt refusal at 346. | 44/44 in 3.45 s. Final 45/45 in 3.21 s. |
| Independent draft recheck | Three failed with 75 passing in 5.50 s at lines 181, 271 and 282 before the draft comparison and input diagnostics. | Included in the final build and installed selections above. |
| Release-tag policy | 26/26 in 760 ms. | 26/26 in 756 ms. |
| Desktop main and shared, CLI and doctor | Final seven-file candidate. | 1,069/1,069 across 53 files in 96.18 s. |

Desktop typechecking and Biome over all five code files passed. Offline Semgrep 1.178.0 checked the seven plan files with no findings or errors. Offline YAML parsing covered six jobs. Shell syntax passed for all 24 run blocks. Node syntax passed for the inline archive module and four changed scripts. These checks did not execute any workflow step.

The dry drivers exercised three synthetic transitions, twelve retained images, six restorations, eighteen retries, four manual paths, one migration and one owner recovery. Each reported zero installations. Both unconfigured native commands refused with status 1. The release gate reported status 3 for unavailable protected inputs and status 1 for invalid requests. No protected receipt was created.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/release-gate.test.ts apps/desktop/src/main/package-security.test.ts apps/desktop/src/main/update-manifest.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/release-gate.test.ts apps/desktop/src/main/installed-upgrade.test.ts apps/desktop/src/main/installed-recovery.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
node --test --test-concurrency=1 scripts/release-tag.test.mjs
pnpm --filter @ocw/desktop typecheck
node apps/desktop/scripts/installed-upgrade.mjs --dry-run
node apps/desktop/scripts/installed-recovery.mjs --dry-run
```

## Deviations from Plan

- **Rule 2.** The ordinary hosted jobs lacked the archive input required by the existing standalone runtime. Their source now acquires the official pinned Node 24.22.1 archive for the current target and checks its byte count and digest before use. No download occurred here. Signing runners require the separate preprovisioned archive set.
- **Rule 2.** In addition to checking the writer's checksum file, a separate reader verifies the downloaded draft against the three original authenticated deliveries before publication.
- Only the seven planned source paths changed. This isolated non-Git mirror has no task commits or shared planning changes. The coordinator owns the global ledger, joined verification and commits.

## Open qualifications

The production trust lists and the approved provider registry at `apps/desktop/scripts/release-gate.mjs:179` intentionally remain empty. The real signer and platform publishers, private authenticated write-once transfer, protected OS observers, release settings, stable signed predecessor and successor and canonical delivery require separate owner approval. Do not promote dry inventories or synthetic results. Keep DESK-04 open. No external CI, live services, credentials, signing, publication, native installation or machine changes were used.

The owner must verify the actual environment restrictions, permissions, stable pins and immutable delivery, run the package and release-manifest inspectors on each target, then review signed installed results for macOS arm64, Windows x64 and Linux x64. Manual Debian installation, first ad hoc migration and real keyring continuity remain unqualified. Preserve protected recovery evidence on failure. Do not automatically republish or downgrade.

## Self-Check: PASSED

Verified source graph `a4a09cd35a124358a1d2e417c383cdd5ea6f0a01d5d840565e663271d40d4cb2` was supplied by the coordinator. The sorted path and byte digest of the seven changed sources excluding this summary is `d4eb620cf7e1af4a1271b471ef1dc9628e6ea9e95fde478337ebda7d56715eb8`. The per-file SHA-256 manifest digest is `a63a0f5045813be97d54dba4994f2b167f1e631203ead9bb7c8bae535a3eeb64`. File presence, names, digests, metadata and test counts were checked locally.
