---
phase: 09-desktop-shell-and-adapter-hardening
plan: "10"
subsystem: desktop
tags: [electron, node, package, updates, supervision]
requires:
  - phase: "09-04"
    provides: Native checkout companion and package checks
  - phase: "09-07"
    provides: Protected local supervision and launch handoff
provides:
  - Pinned standalone desktop interpreter with upstream license and target checks
  - Private macOS swap runner independent of the installed and replacement applications
  - Shared package and update runtime checks using isolated children
affects: ["09-11", "09-12", "09-13", "09-14"]
tech-stack:
  added: []
  patterns: [offline archive verification, fixed child environment, private swap staging]
key-files:
  created:
    - apps/desktop/scripts/runtime-inputs.mjs
    - apps/desktop/scripts/runtime-inputs.d.mts
    - docs/adr/0082-standalone-desktop-runtime.md
  modified:
    - apps/desktop/scripts/after-pack.cjs
    - apps/desktop/src/main/daemon-launch.ts
    - apps/desktop/src/main/daemon-launch.test.ts
    - apps/desktop/src/main/mac-update.ts
    - apps/desktop/src/main/mac-update.test.ts
    - apps/desktop/scripts/check-package.mjs
    - apps/desktop/scripts/check-update-manifest.mjs
    - apps/desktop/src/main/update-manifest.test.ts
    - apps/desktop/electron-builder.yml
    - apps/desktop/scripts/build.mjs
    - apps/desktop/src/main/mac-swap-helper.ts
    - apps/desktop/e2e/support/mac-dummy-app.ts
    - apps/desktop/e2e/update.e2e.ts
key-decisions:
  - "The main bundle pins the interpreter, license and target independently of the installed receipt."
  - "Only the verified installed executable may supply the detached runner."
  - "Native package checks run with a disposable profile, an empty search directory and synthetic descriptors."
requirements: ["DESK-02", "DESK-04"]
requirements-completed: []
actuals:
  tokens: 18063
  tasks: 2
  commits: 0
duration: 25min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 10 · Standalone desktop runtime

**Packaged launches verify a pinned Node executable and its license. The macOS updater runs an independent copy that survives both app renames.**

## Source and scope

The coordinator's isolated 09-07 graph includes 09-06, 08-16 and 08-18. Its SHA-256 is `3b47453998085db4d4f214cea0d6f56f404437481795853d861c3c0c5da1026d`. The 16 delivered source paths above hash to `fea556fd728e1f3ef6b0cf0172e50cedc771c5f0c534c38ac36af32e5d9756e8`, using sorted relative names followed by NUL, file bytes and NUL. The summary is excluded. The actuals use 72,249 unified diff characters divided by four and rounded up.

1. **Launch and packaging.** ADR-0082 records the version, release receipts and target restrictions. The hook accepts reviewed local inputs for macOS arm64, Linux x64 and Windows x64. It extracts only the executable and complete upstream license, verifies the result and records the inventory. The installed launcher checks the target, receipt, license, executable and bundled module. It uses an absolute interpreter and entry, retains protected developer launch restrictions and leaves the folder and identity descriptors separate. An explicit environment list preserves local profile and runtime policy while excluding loader options, inspectors and ambient credentials. Even Node's automatic coverage propagation is suppressed.
2. **Swap and inspection.** The macOS updater checks both runtimes, copies only the installed runner and the archive's helper into private staging, and binds their filesystem identities and helper bytes to the intended install. Before dispatch it checks both directories and both files again. It starts the helper with closed stdio, a fixed working directory and no inherited Node settings. Both inspectors verify the target, entry, companions, SDK and dependency locations, exclude vendor CLIs, exercise the browser engine and run a synthetic adapter with inert descriptors in its parent. Full release checks refuse the metadata-only switch. The existing release flag, checksum, identity and seal checks remain required.

## Verification

Node 24.22.1 and pnpm 12.8.1 used the preinstalled workspace. All selections used `pnpm exec vitest run --project unit --maxWorkers 1` through the shared slot. Counts overlap. The final selections had no skips.

| Selection | Regression and final evidence |
| --- | --- |
| `apps/desktop/src/main/{daemon-launch,config-store}.test.ts` | Baseline 74/74 in 1.23 s. Two of 75 failed in 1.50 s on an absent packaged runtime and injected environment. The tracer passed twice at 84/84 in 1.14 s each. Isolated staging then exposed a missing import at 84/85 in 1.12 s. The final checks passed 85/85 in 1.22 s and 1.17 s. |
| `apps/desktop/src/main/{mac-update,update-manifest,mac-swap}.test.ts apps/local-runtime/src/bundle.test.ts` | Baseline 108/108 in 9.28 s. 15 of 121 failed in 7.33 s on substituted inputs, stale installs, the old detached command and missing runtime checks. The first pass reached 121/121 in 7.29 s. Two further regressions caught an invalid replacement and a script path alias in the two affected suites. Final 123/123 in 7.67 s. |
| `apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts` | Final 650/650 in 40 files in 55.28 s. |

`pnpm --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck` passed. Biome checked 14 typed and script files. Semgrep 1.178.0 scanned all 16 paths against the local rules with zero findings and zero errors. No new skip or stub markers were found.

## Local distribution evidence

The [Node release fingerprints](https://github.com/nodejs/node/blob/v24.22.1/README.md#release-keys) and [active release keyring](https://github.com/nodejs/release-keys) were checked independently. The [24.22.1 checksums](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt) matched release signer `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356` under both detached and cleartext verification. The detached payload SHA-256 was `fdfbffc969c0f604beff0124d409b33a43b53f5c681d6220f80023e0d6df9dc4`. Each whole archive matched the signed list before member access. A separate tar and ZIP reader measured every member independently. The native staging code matched those executable and license digests for all three targets. Changing the target or a byte of the executable, license or receipt caused refusal. Only the Darwin arm64 interpreter was executed.

On macOS arm64, the Foundation signature passed strict verification. The interpreter reported the pinned version with an empty search path. A temporary hook and bundled launcher started a synthetic supervised entry with the two private descriptors and refused a changed module. A second isolated fixture used the actual daemon bundle, native companions and local SDK files. Poisoned Node options, inspector settings, loader paths and credential sentinels stayed out of the children. The checkout admission, check and release, folder probe, browser check, SDK import and synthetic adapter all passed. The adapter did not inherit the two file handles.

The unpacked inspector ran once on a synthetic signed app. The update inspector checked both the unpacked and extracted versions, including strict signature verification. Six independent byte changes to the executable, receipt, license, daemon and companions were rejected. So were an added vendor CLI directory and a missing license. An independent swap check used disposable ad hoc bundles, the real bundled helper and an already exited synthetic process. The updater base and dispatch were isolated in the harness. The helper completed both renames, removed staging and wrote an installed result. The replacement retained its strict seal. None of these fixtures qualifies the full product.

## Deviations from plan

- **Critical integration.** The strict TypeScript consumer required the adjacent declaration. The macOS signer preserves the already verified upstream Node signature. The fixture builder and updater journey use verified Darwin archives, temporary profiles and the mock keychain. The helper and build comments now describe standalone execution.
- **Isolated build fix.** The private package command stages only the hook. After an observed missing-module failure, the already scoped build script also copies the verifier into its build directory outside both packaged payloads. The hook reads that fixed local path. The direct package checker uses the Node main-module flag so a temporary-directory alias cannot silently skip it.
- **Execution boundary.** This source-only graph has no Git metadata. No commits, shared planning edits, full package builds, external CI, publication, real accounts or installed application launches were performed here.

## Open gates

The coordinator owns the full matching product build and isolated browser trials. With `OCW_NODE_ARCHIVES` set to the reviewed private local directory, run `pnpm --filter @ocw/desktop package`, `node apps/desktop/scripts/check-package.mjs`, `node apps/desktop/scripts/check-update-manifest.mjs` and `pnpm --filter @ocw/desktop test:update` on the appropriate isolated runners. Linux and Windows native execution are pending. Windows has no POSIX folder companion and must not claim one. Distribution signing, notarization, fuses and the previous-version product upgrade remain separate.

The staged update must match the current Node pins. A future runtime bump needs an explicit compatibility decision. The swap checks bind the directories through dispatch. The unchanged detached helper still waits for app and daemon exit before its existing path-based rename. This plan does not establish resistance to same-user replacement during that wait. Device and account trust checks remain independent of local service status.

Run `pnpm verify` on the exact combined tree before any commit. DESK-02 and DESK-04 remain open at phase level.

## Self-Check: PASSED

The summary front matter parsed successfully. All 16 declared source files exist and their sorted digest matched the recorded value. No new skipped tests, unfinished markers or absolute host paths were found in this evidence.
