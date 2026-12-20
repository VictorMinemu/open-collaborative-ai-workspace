---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "18"
subsystem: local-runtime
tags: [device-trust, service, doctor, cli, work-zone]
requires:
  - phase: "08-15"
    provides: Signed exchange, authenticated socket and negotiated resume
provides:
  - Read-only protected identity diagnostics and safe setup reuse
  - Managed legacy file retirement after authenticated reconnect
  - An isolated owner-authorized service fixture across restarts
affects: ["08-20", "08-22", "08-25", "08-26"]
tech-stack:
  added: []
  patterns: [protected supervisor, private inherited pipe, identity recheck, conditional retirement]
key-files:
  created: []
  modified:
    - apps/local-runtime/src/cli.test.ts
    - apps/local-runtime/src/cli.ts
    - apps/local-runtime/src/config.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-key-store.ts
    - apps/local-runtime/src/doctor.test.ts
    - apps/local-runtime/src/doctor.ts
    - apps/local-runtime/src/setup.test.ts
    - apps/local-runtime/src/setup.ts
    - e2e/support/headless-server.test.ts
    - e2e/support/headless-server.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/support/work-zone-device.ts
    - e2e/tests/work-zone-headless-server.spec.ts
key-decisions:
  - "Reopen the protected slot and re-read the saved profile after the daemon exchange."
  - "Record a fixed-length digest of the managed file and replacement identity. Retire only after signed welcome and negotiated resume."
  - "Keep the test key inside a loopback-only supervisor. The service receives public metadata and individual proofs over an inherited pipe."
requirements-completed: []
duration: "28 min"
completed: "2026-12-15"
status: complete
actuals:
  tokens: 36590
  tasks: 2
  commits: 0
---

# Phase 8 Plan 18: Signed service setup and diagnostics

Setup and doctor verify the saved service key with the daemon's exchange. The disposable service signs a fresh connection on restart and keeps its device and project IDs.

## Revision and scope

The coordinator's isolated graph-0815b contained the frozen 08-15 prerequisites. The fourteen original files hashed to `f5a451bffcf989083bcca2c61a6f9f5658252863cba11a8daa4c93dd20c1c878`. The final source digest is `115c66f39f76d56df7675f06a641c46c08c2d7993df93a4820c0e08203eb3f3c`. Both use SHA-256 with sorted relative names, NUL, file bytes and NUL, excluding this summary. The unified diff has 146,360 characters. The coordinator owns integration, shared planning state and the eventual commit.

- Started at 02:39:49 UTC on December 15, 2026. Finished at 03:07:54 UTC.
- This plan changed no primary checkout or installed service. Test credentials and homes were disposable. No external CI or provider requests ran.

## Tasks completed

1. **Setup and doctor.** Confirm the saved workspace, tenant, device, account, service manager and protected reference before reuse. Perform the same signed exchange as the daemon. Recheck the generation, key, approval and saved registration after the request. Keep the idle restart and active-session protections. Distinguish locked, positively lost, mismatched, revoked or refused, legacy, unavailable and network states. Never enroll on probe failure. Require explicit approval of the existing ID on upgrade and direct a confirmed lost key to replacement. Revocation requires a new identity in a fresh profile.
2. **CLI and browser fixtures.** Keep typed and interactive pairing on the same protected flow. Detect legacy files by metadata alone. Stage a digest only after a successful upgrade and check the fresh binding, private regular file, owner, link count, file identity and live signed link before removing the old managed file. Leave external credentials to their owners. The disposable supervisor holds its Ed25519 slots in memory. Shared browser fixtures check the signed request against the owner's review. The installed service spec checks the code and fingerprint on screen, requires a clean disconnect and the same IDs after reconnect, and defines collaborative sessions for both widths.

## Local verification

All runs used one Vitest worker. Counts for filtered runs below concern selected tests only. Filtered cases were included in the final unfiltered run. Elapsed test times are Vitest durations.

| Check | Observed result |
| --- | --- |
| Initial setup and doctor | 18 failed and 82 passed in 1.94 s with the original probes. A stale output assertion then failed with 102 passing in 1.89 s. A held-exchange registration change exposed one failure with 103 passing in 1.62 s. |
| Tracer and required repeat | 104/104 in 1.78 s and 1.77 s. After adding version validation, the final selection passed 105/105 twice in 1.92 s and 2.04 s. |
| Initial CLI and helpers | 7 failed and 78 passed in 50.04 s. The old setup fixtures presented bearer files, and the parser expected the old prompt. |
| Retirement and supervisor | 9 selected retirement tests failed in 1.59 s before the helper existed. All 10 selected checks passed in 2.47 s. Both separate-process setup cases failed in 1.18 s before supervisor wiring, then passed in 3.55 s. Both enrollment entry points and both upgrade cases passed in 10.70 s. |
| Review and diagnostics | 13/13 helper checks in 1.19 s. Three new review and child exit cases failed in 1.03 s, then all 16 passed in 1.41 s. Two additional ambient-credential and version disclosure checks failed in 1.68 s, then passed in 1.75 s. |
| CLI startup compatibility | The first joined unit selection passed 586/587 in 130.97 s. WR-07 identified conditional CLI startup. Restoring unconditional entry and deferring protected operations for immediate supervisor registration passed all four targeted checks in 6.77 s. |
| Final combined unit selection | 588/588 in 15 files, 123.19 s, zero skips. Total command time was 124 s. |
| Compiler and guards | Local Runtime and E2E TypeScript checks passed in 6 s combined after guarding nullable child streams. Biome checked 14 files. Semgrep 1.178.0 scanned 14 files with zero findings or errors. |
| Standalone entry | The offline 0.6.1 build and manifest hashes passed in 1 s. Two loopback cycles completed in 2 s with eight challenges, eight returned tokens, two signed socket proofs and zero proof failures. Setup, negotiated resume, project sync, doctor and clean shutdown succeeded twice. |

The final combined selection covered setup, doctor, CLI, configuration, service installation and handover, install script, protected store, pairing, desktop configuration, project paths, daemon, Device Link and both E2E helper suites. Within that run, the CLI, configuration and both fixture test files passed all 99 checks. The service, handover and installer files passed all 97 checks.

The bundle carried the coordinator-provided source label `4cd8c086e1424fed89e8b11987537f70316bade8`. The measured 933 source and configuration inputs hashed to `a95f25a08b5db42629835ace69adf5018d3943bb404570ba3442f69054334b03` before and after building. The entry SHA-256 was `9fc5f07fc2d6be39bc95e8795edc1d23ac202233f9a04697c6ef77387117d1e3` and the external lock SHA-256 was `e4e19956eb6a2991d77b761fb6a26da9661542ab4303069d9e3cb601348e0907`. The first standalone launch needed its pinned external SDK, supplied by a scratch-only link to existing workspace dependencies. The original smoke observer looked for projects in hello. Reading the actual projects.sync frame fixed the observer. The final build and both cycles were repeated after restoring unconditional CLI startup. Only the standard ad hoc local helper signatures ran. There was no package installation, certificate use or notarization.

## Deviations from Plan

- **Rule 2, authenticated readiness.** With coordinator approval, exported the existing exchange in `daemon.ts` and attached retirement to the authenticated ready callback. A token exchange alone cannot confirm the socket or its resume. Saved profile inspection in `config.ts` moved into task 1 to prevent silent registration replacement.
- **Rule 2, fixture privacy.** Added the planned shared fixture test and the approved headless helper and its test. Raw setup or daemon streams are excluded from diagnostics. Pairing screenshots, videos and traces are disabled. The two browser widths have distinct fixture names.
- **Rule 1, compatibility.** Kept the existing handover regression and restored unconditional main on import. There is no environment-driven provider or test-only startup bypass.

## Threat Flags

| Surface | Mitigation |
| --- | --- |
| Local retirement marker | Only a digest is persisted. A changed identity, symlink, shared file or stale link leaves the old credential untouched. |
| Embedded CLI supervisor | Single registration through the existing trusted provider interface. The test-only private pipe restricts the workspace to loopback and bounds each operation. No private key crosses it. |

## Remaining gates

DEV-02 stays open. The coordinator owns joined PostgreSQL and Redis compatibility, the protected desktop and phone browser journeys including actual session execution, and full `pnpm verify` on the exact combined tree before any commit. Native Linux and macOS protected-store and service restart or reboot qualification remain separate. The synthetic supervisor gives no evidence of a real installed key store. No staging, commits or shared state updates were authorized in this isolated snapshot.

## Self-Check: PASSED

The front matter parsed. All fourteen regular source files were checked against the digest above. No production stubs or disabled tests were introduced.
