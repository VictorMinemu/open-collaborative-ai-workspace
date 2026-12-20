---
phase: 09-desktop-shell-and-adapter-hardening
plan: "33"
subsystem: desktop
tags: [linux, appimage, deb, updates, release-proof]
requires:
  - phase: 09-29
    provides: Desktop fuses, installed executable resources and runtime checks
  - phase: 09-30
    provides: Canonical signed release proofs and pinned trust policy
  - phase: 09-32
    provides: Joined Windows publisher verification and platform updater handoff
provides:
  - Independent verification of final Linux x64 AppImage and amd64 Debian packages
  - Verified sibling installation for a writable AppImage with rollback on launch refusal
affects: [09-34, 09-35, 09-36, 09-37]
tech-stack:
  added: []
  patterns: [detached signatures, signed release manifest, sibling staging]
key-files:
  created:
    - apps/desktop/scripts/linux-release.mjs
    - apps/desktop/scripts/verify-linux-package.mjs
    - apps/desktop/src/main/linux-release.test.ts
    - apps/desktop/src/main/linux-release.ts
    - apps/desktop/src/main/testing-linux-release.ts
  modified:
    - apps/desktop/scripts/release-proof.mjs
    - apps/desktop/src/main/platform-updater.ts
    - apps/desktop/src/main/platform-updater.test.ts
    - apps/desktop/src/main/app-update.test.ts
    - apps/desktop/scripts/check-update-manifest.mjs
    - apps/desktop/src/main/update-manifest.test.ts
key-decisions:
  - Bind each package signature to its kind and the exact independently authenticated release envelope.
  - Retain the pinned AppImage transport and replace its unlink-first installation with verified sibling staging.
  - Keep Debian packages and unwritable installations on the canonical manual route.
requirements: [DESK-04]
requirements-completed: []
actuals:
  tokens: 15961
  tasks: 2
  commits: 0
duration: 18min
completed: "2026-12-15"
status: complete
scope: implementation
verification: pending-native-linux
---

# Phase 09 Plan 33: Linux release authentication and AppImage updates

The protected producer now signs the two completed Linux packages separately. The desktop checks the selected AppImage and its destination before handing off an update. The manual command verifies either package without installing it.

## Tested revision

The isolated non-Git input was graph-0932 at SHA-256 `005f7904c188d579e1ac8e6609f5b715e3026a94210da7c96193825c9ddde229`. The 11 changed paths above have aggregate SHA-256 `416144f14a86790d895a60357d402e518126a76ef23c0f3ed8d50698368768d5` over sorted relative names, NUL, file bytes and NUL. The per-file manifest digest is `9a421427d9f4f2dbb40e722fcd7514469565bf2f40ea0c850d6431c983874e58`. Both exclude this summary. The actual token estimate uses 63,841 unified-diff characters divided by four and rounded up.

## Implementation

1. The producer validates the final type-2 x86-64 AppImage, including a declared embedded blockmap, and the Debian amd64 control metadata and exact version. A protected caller must stage the returned feed and both versioned `.sig` files. Each signature covers the package kind and canonical release envelope under the `ocw/desktop-linux-package/v1` domain. The independent verifier measures the delivered bytes, validates the release and detached signatures against the same trusted public key policy and rechecks file identity. No private key enters the packaging code. The reader bounds metadata and does not unpack or run the Debian payload.
2. The GitHub updater checks the current Linux x64 mount, owned writable image and directory, selected helper cache, notification and signed file. It rechecks the choice at installation, copies beside the destination, measures the staged and published bytes and uses the existing updater launch API. A versioned image keeps its predecessor until launch starts. A custom name has a private backup for rollback if launch fails. Status and policy tests retain the manual release route for Debian and unwritable installations at all three update levels. The unpackaged loopback path stays separate.

### Manual verification

From the source root, with each matching signature beside its download, use the desired command. These example filenames correspond to the synthetic test release. Production verification requires provisioned pins.

```sh
node apps/desktop/scripts/verify-linux-package.mjs --file OCW-v1.2.3-linux-x86_64.AppImage --type appimage --version 1.2.3
node apps/desktop/scripts/verify-linux-package.mjs --file OCW-v1.2.3-linux-amd64.deb --type deb --version 1.2.3
```

The tests used ephemeral Ed25519 pairs, inert files and imported command logic with synthetic public trust. The standalone process rejected the fixture under the unprovisioned production policy and returned a fixed failure message. No signing service, installation or publishing operation ran.

## Verification

All checks ran locally in serial, using the prepared dependencies, one worker and isolated fixtures.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/linux-release.test.ts apps/desktop/src/main/release-proof.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/platform-updater.test.ts apps/desktop/src/main/app-update.test.ts apps/desktop/src/main/linux-release.test.ts apps/desktop/src/main/release-proof.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/update-manifest.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm --filter @ocw/desktop typecheck
```

| Check | First observed outcome | Final result |
| --- | --- | --- |
| Release producer and proof | Baseline 5 passed in 141 ms. The new verification import at `linux-release.test.ts:28` was missing, with 12 failed and 5 passed in 226 ms. | 17/17 in 389 ms, repeated in 388 ms before task 2. Expanded selection 18/18 in 612 ms and 470 ms. |
| Manifest inspector | The signature count at `update-manifest.test.ts:213` and protected inspection at line 440 failed, with 39 passing in 3.47 s. | 41/41 in 4.53 s. |
| Platform updater and controller | Baseline 91/91 in 1.06 s. The previous installer failed 22 new cases, with 112 passing in 3.41 s. Initial assertions at `platform-updater.test.ts:490,535,568,588,615` covered publication, changed eligibility, cache and architecture, rollback and discovery. | 134/134 in 1.42 s, then 136/136 in 1.85 s after expanded checks. |
| Canonical bytes and staging | A leading byte-order mark was lost during decoding at `linux-release.test.ts:205`, with 1 failure and 135 passes in 1.89 s. The updater refused a download changed during staging and kept the original image intact. | Both included in the final 136. |
| Desktop main, shared, CLI and doctor | Integrated producer and consumer regressions | 975/975 in 50 files in 82.42 s. |

No required test was skipped. These overlapping counts are independent runs. Desktop typechecking passed in 3 s. Biome checked 11 files in 77 ms. Offline Semgrep 1.178.0 using the repository rules reported zero findings and zero errors across all 11 files.

## Deviations from Plan

- **Rule 2.** The approved inspector and regression in `check-update-manifest.mjs` and `update-manifest.test.ts` enforce the protected sidecars and preserve unsigned development inspection. The approved `testing-linux-release.ts` supplies synthetic fixtures for tests only.
- **Rule 1.** The pinned AppImage installer removed the old image before moving the replacement. The reviewed local override uses a verified sibling and retains rollback bytes. The metadata decoder also preserves a leading byte-order mark for canonical checks.
- This donor contains no Git or central planning changes. The coordinator owns integration, the final ledger and `pnpm verify` on the exact combined tree before any commit.

## Open qualifications

DESK-04 remains open. Production trust pins, real signing and publication were unavailable by design. The dedicated Linux x64 host still needs `pnpm --filter @ocw/desktop package:linux`, final package inspection, an actual AppImage upgrade and a separately verified manual Debian installation. Verify the exact release version without an extra distribution iteration and the emitted control tar format. The reader supports plain, gzip and zstd control archives. Other control encodings fail closed. Native launch recovery, the keyring, Chromium and daemon checks require separate evidence on the unchanged host. No kernel or host configuration was changed.

## Self-Check: PASSED

All 11 source paths, the sorted per-file manifest, the aggregate digest and the recorded local test totals were checked. The native and production qualifications above remain pending.
