---
phase: 09-desktop-shell-and-adapter-hardening
plan: "32"
subsystem: desktop
tags: [electron, windows, authenticode, nsis, updates]
requires:
  - phase: "09-29"
    provides: Verified archive, standalone Node and external resource inventory
  - phase: "09-30"
    provides: Independent release metadata and exact artifact verification
provides:
  - Windows x64 signing order and protected publisher checks for the per-user NSIS package
  - Publisher and installer validation on both the download and cached installation paths
affects: ["09-35", "09-36", "09-37"]
tech-stack:
  added: []
  patterns: [reviewed publisher identity, bounded native verification, per-user NSIS]
key-files:
  created:
    - apps/desktop/scripts/windows-release.mjs
    - apps/desktop/src/main/windows-publisher.test.ts
    - apps/desktop/src/main/windows-publisher.ts
    - apps/desktop/src/main/windows-release.test.ts
  modified:
    - apps/desktop/electron-builder.yml
    - apps/desktop/scripts/build.mjs
    - apps/desktop/scripts/check-update-manifest.mjs
    - apps/desktop/scripts/package.mjs
    - apps/desktop/src/main/platform-updater.test.ts
    - apps/desktop/src/main/platform-updater.ts
    - apps/desktop/src/main/update-manifest.test.ts
    - apps/local-runtime/scripts/build-bundle.mjs
key-decisions:
  - "Require a reviewed publisher name and SHA-256 certificate digest in addition to independent release proof."
  - "Sign both embedded helpers before hashing and preserve the existing independently pinned Node executable."
  - "Repeat the publisher and final byte checks on the installer selected by NSIS at quit."
requirements: ["DESK-04"]
requirements-completed: []
actuals:
  tokens: 17762
  tasks: 2
  commits: 0
duration: "17 min"
completed: "2026-12-15"
status: complete
scope: implementation
verification: pending-native-windows
---

# Phase 9 Plan 32 · Windows release and update checks

**The protected Windows builder and NSIS updater require the same approved publisher. A cached installer must pass the independent release proof, native verification and the final file check before installation.**

## Revision and scope

The coordinator supplied graph-0929 at SHA-256 `f60553d171bc8cbf1219b666bc827edcab7cc15e295040089072d0155d5c94e4`. The local tree contains the 09-29 package inventory and 09-30 release verifier. Testing used the installed Node 24.22.1 and pnpm 12.8.1 pins on macOS arm64. The pinned desktop dependencies include electron-builder 26.16.1 and electron-updater 6.8.11.

| Set | Files | SHA-256 |
| --- | ---: | --- |
| Plan files | 9 | `ee3b1a1b106cb9777a2bf64daf6346b74b7c026acea1f0702a00c2b56b7d4c38` |
| Approved supporting files | 3 | `bf6449b6828654b2fc8656cad3b2d3729c9a9415bb5e8c238cb91eb7a254c52a` |
| Complete source set | 12 | `5a5caf96d465eb3ae9f696d4ad3a050e9aa4de3142abe986e20b945ec01ccb4c` |
| Sorted per-file checksum manifest | 1 | `c4c3e4c516643813c6c96e7dff358faa36d88dc584fb798fc73a1dc6f48ac6f1` |

Each source set uses sorted relative names, each followed by a zero byte, the file bytes and a zero byte. It excludes this summary. The local unified diff measures 71,046 characters.

## Task 1 · Protected release inspection

- The ordinary Windows builder explicitly disables signing. A protected native x64 build switches to a separate configuration that requires a single per-user NSIS target, enables publisher verification and refuses alternate signers, publisher overrides and elevation helpers. The Mac and Linux defaults remain unchanged.
- The compiler verifies the original checkout and control helpers. The signing hook checks their declared input bytes, applies the protected operation, compares the PE image outside the certificate fields and updates the embedded helper sizes and hashes. The build verifies the signed checkout copy and signs additional native daemon files before sealing resources. The separately reviewed Node binary retains its upstream signature and byte pin.
- Protected packaging checks the signed application, temporary uninstaller and final installer in order. It rechecks the final application and setup bytes, the publisher configuration and the installed resource tree. The native signing command requires SHA-256, a reviewed timestamp service and success from the platform verifier. The inspector also requires independent release proof. A feed cannot supply a publisher identity.
- The tests use inert PE fixtures, synthetic publisher evidence and a deterministic local signing boundary. They exercise a same-size code substitution, malformed identities, unsigned files, chain and timestamp failures, wrong certificate or architecture, changed helper input, signing order and final-file substitution.

## Task 2 · The selected NSIS installer

- The production NSIS selection verifies the configured name and the native certificate on a fresh download. The readiness check also runs on cache hits. It binds the installer path, per-user selection, file name and digest to the release and rejects an additional web package or admin request.
- The main process requests Windows Authenticode results with a fixed command and bounded input, output and timeout. It checks the embedded signature, signer and timestamp chains, exact publisher and certificate digest. Readiness waits asynchronously. The synchronous quit path rechecks the native result and SHA-512 against the same selection and consumes authorization once. File replacement, a new update check or a verifier failure invalidates readiness. A launch refusal cannot trigger a retry through elevation or file association.
- The factory tests use the normal signed-release verifier with a temporary key, an in-memory native downloader and injected native results. They cover fresh and cached wrong-publisher results, a timeout, an unsigned hit, invalidation by a new selection, file replacement, changed cache metadata and a successful one-use install decision. No installer runs in these tests.

## Verification

The local runner serialized each command. The groups overlap, so their counts describe separate runs.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/update-manifest.test.ts apps/desktop/src/main/windows-release.test.ts apps/desktop/src/main/package-security.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/platform-updater.test.ts apps/desktop/src/main/windows-publisher.test.ts apps/desktop/src/main/release-proof.test.ts apps/desktop/src/main/app-update.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm --filter @ocw/desktop typecheck
```

The runner passed the twelve source file names in the header to `pnpm exec biome check --max-diagnostics=200` and `semgrep scan --config .semgrep/rules.yml --error --json --quiet --jobs 1 --metrics=off --disable-version-check --no-git-ignore`.

| Selection | Outcome | Duration |
| --- | --- | ---: |
| Initial release tests | 57 passed in 2 files | 4.35 s |
| Initial updater tests | 75 passed in 3 files | 0.95 s |
| Release regression | 13 failed and 57 passed | 4.61 s |
| Release checks and repeat before expansion | 72 passed in 3 files each | 4.42 s and 4.39 s |
| Updater regression with simulated x64 target | 25 failed and 77 passed | 1.16 s |
| Final release checks | 72 passed in 3 files | 4.46 s |
| Final updater checks | 102 passed in 4 files | 1.03 s |
| Desktop main, shared, runtime CLI and doctor | 884 passed in 47 files | 76.74 s |
| Desktop typecheck | Passed | 2 s |
| Biome | 11 supported files clean | 43 ms |
| Semgrep 1.178.0 | 12 files, zero matches or errors | Local scan |

The release regression failed at `update-manifest.test.ts` lines 434 and 444 on the accepted feed field and missing protected publisher diagnostic. The first updater fixture encountered the development host's architecture check. The corrected x64 fixture reached the actual wrong-publisher assertions at `platform-updater.test.ts` lines 319 and 322 before any updater changes. Both the fresh download and the cached preparation resolved when they should have refused. The final runs skipped no required unit case.

## Deviations and open gates

- The coordinator approved three supporting changes. Desktop `build.mjs` signs before embedding and sealing. Desktop `package.mjs` selects the protected Windows builder. Local Runtime `build-bundle.mjs` shares the optional native desktop callback with 09-31. The runtime script matches the 09-31 input at SHA-256 `a5fe653f599e942d3e355ae96b4e61748af5b7633f5edeaa0a0408bead32935b`. The coordinator owns the combined Mac and Windows hook checks, including the runtime bundle and folder artifact suites.
- The release signer tool pin, timestamp service, approved Windows publisher certificate and production release key remain unprovisioned. Protected execution refuses missing approval. No signing credentials, host changes, published feed, network service or native Windows execution were used.
- The protected Windows x64 host is unavailable here. Keep `pnpm --filter @ocw/desktop package:win`, real signature and timestamp verification of nested code, application, uninstaller and setup, wrong-publisher rejection, per-user upgrade, DPAPI reopening and rejection under a second logon SID open. The signed publication and installed update journey need separate evidence. DESK-04 remains open.
- This isolated snapshot has no Git metadata. The coordinator owns shared planning updates, native and package evidence, and the required `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

The listed sources and checksum manifest match the local receipts. Completion covers the two implementation tasks and their local checks. Native release qualification remains open.
