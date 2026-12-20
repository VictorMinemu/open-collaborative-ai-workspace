---
phase: 09-desktop-shell-and-adapter-hardening
plan: "30"
status: complete
subsystem: desktop
tags: [desktop, updates, ed25519, release-inspection]
requires:
  - phase: "09-10"
    provides: Standalone runtime inspection and the packaged update boundary
provides:
  - Shared versioned release proof covering exact platform artifacts and companion manifests
  - Independent client checks before download, native preparation and install
  - A digest-only signer interface, read-only inspector and proposed ADR-0084
affects: ["09-29", "09-31", "09-32", "09-33", "09-34", "09-35", "09-36", "09-37"]
tech-stack:
  added: []
  patterns: [pinned release authority, canonical metadata, digest-only signer requests, explicit unsigned inspection]
key-files:
  created:
    - apps/desktop/src/main/release-proof.ts
    - apps/desktop/src/main/release-proof.test.ts
    - docs/adr/0084-desktop-release-trust.md
    - apps/desktop/scripts/release-proof.mjs
  modified:
    - apps/desktop/src/main/platform-updater.ts
    - apps/desktop/src/main/platform-updater.test.ts
    - apps/desktop/scripts/check-update-manifest.mjs
    - apps/desktop/src/main/update-manifest.test.ts
key-decisions:
  - Packaged updates require independently provisioned public trust. An empty production pin set blocks authorization.
  - Sign canonical target metadata and verify both the serialized feed and the final assets. Keep manual downloads distinct.
  - Keep ADR-0084 proposed until the human publisher and installed release gates pass.
requirements: ["DESK-04"]
requirements-completed: []
actuals:
  tokens: 16910
  tasks: 2
  commits: 0
duration: "18 min"
completed: "2026-12-15"
---

# Phase 09 Plan 30: Independent desktop release trust

**The updater and release inspector now require an independently signed description of the exact release files. The synthetic producer and verifier agree on the macOS, Windows and Linux layouts. Production trust remains unprovisioned.**

## Execution

Started at 2026-12-15T13:40:04Z and finished at 2026-12-15T13:57:47Z. The coordinator supplied the non-Git graph-0913 mirror with 6,887 paths at `cd8e487bfd220b59f9ff1dc3cd93e944333b09a7da25dd8079797f14e40677a9`. The four pre-existing paths had aggregate digest `8a3982e82aa93b1f95e99e89c325ae8cc49b403d441101b44283c88c5b2d517f`. The eight final paths above have SHA-256 `680134a742dbc8cb12574590c3d9f45fb93057f8b43e031bb05a87cf52d17f82`. The digest input is each sorted relative name, NUL, raw bytes and NUL. The summary is excluded. The estimate uses 67,637 unified-diff characters divided by four and rounded up.

### Task 1. Verify a release in the platform factory

- Verify strict canonical metadata under a versioned domain. Check the Ed25519 public key identifier, role, OS and architecture, stable version range, issue and expiry times, revocation list, names, sizes, SHA-512 digests, and the embedded AppImage blockmap size when supplied.
- Preserve canonical GitHub releases, the existing platform factory, unpackaged loopback tests and manual fallbacks. Reject fabricated test modes. A fresh check invalidates stale authorizations. Require the native event and download result to identify the same file and verify the file before platform preparation. Clear authorization on use and refuse a changed or expired file.
- Disable production differential downloads pending the later cache and installer qualification. Document rotation, revocation and the separate publisher, writer and evidence responsibilities in [ADR-0084](../../../docs/adr/0084-desktop-release-trust.md). ADR-0046 remains in effect.

### Task 2. Produce and inspect matching metadata

- Measure the sealed deliverables through checked regular-file handles. Refuse missing, duplicate, extra, linked and unsafe targets. The signer receives only the purpose, key identifier and a domain-separated SHA-512 digest. Validate its signature, remeasure the files, and verify the serialized result. The producer returns bytes in memory and has no publication command.
- Cover macOS arm64 ZIP and DMG with their two external blockmaps, Windows x64 NSIS with its blockmap, and Linux x64 AppImage plus the manual Debian package. Each set requires the target resource manifest. Manual downloads remain ineligible for automatic installation.
- Label unsigned development inspection explicitly. Refuse a proof in the unsigned path. The protected inspector reads its own production pins and checks signed evidence before running the native runtime inspection. Test pins do not authorize a protected build.

## Local verification

All selections used disposable synthetic fixtures, no network and one Vitest worker. Repeated selections overlap. There were no skipped cases in any complete final selection.

| Selection | Result | Duration |
| --- | --- | --- |
| Tracer before implementation | 2 failed, 11 passed, plus the new proof suite awaiting its module | 490 ms |
| Event and download path regression | 1 failed, 16 passed | 497 ms |
| Tracer before expansion | 19 passed | 398 ms |
| Required tracer repeat | 19 passed | 431 ms |
| Producer and inspector before implementation | 15 failed, 39 passed | 1.93 s |
| Initial full desktop and runtime selection | 705 passed in 42 files | 75.21 s |
| Final tracer | 19 passed in 3 files | 365 ms |
| Final producer and inspector | 56 passed in 3 files | 3.91 s |
| Final desktop and runtime selection | 705 passed in 42 files | 78.54 s |

The first tests accepted unsigned mutable feed metadata and a fabricated test mode. The producer selection initially lacked its module, an unsigned label and an independent release check. Focused regressions also caught a substituted download path, an unchecked DMG blockmap, a stale queued download and error text echoing malformed local values. Name-filtered diagnostics were followed by the complete selections above.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/release-proof.test.ts apps/desktop/src/main/platform-updater.test.ts apps/desktop/src/main/build-flags.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/update-manifest.test.ts apps/desktop/src/main/release-proof.test.ts apps/desktop/src/main/platform-updater.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm --filter @ocw/desktop run typecheck
pnpm exec biome check apps/desktop/src/main/release-proof.ts apps/desktop/src/main/release-proof.test.ts apps/desktop/src/main/platform-updater.ts apps/desktop/src/main/platform-updater.test.ts apps/desktop/scripts/release-proof.mjs apps/desktop/scripts/check-update-manifest.mjs apps/desktop/src/main/update-manifest.test.ts
uvx --offline --from semgrep==1.178.0 semgrep scan --config .semgrep/rules.yml --error --quiet --json --metrics=off --disable-version-check --no-git-ignore --jobs=1 apps/desktop/src/main/release-proof.ts apps/desktop/src/main/release-proof.test.ts apps/desktop/src/main/platform-updater.ts apps/desktop/src/main/platform-updater.test.ts apps/desktop/scripts/release-proof.mjs apps/desktop/scripts/check-update-manifest.mjs apps/desktop/src/main/update-manifest.test.ts
```

The desktop no-emit typecheck passed under the shared slot in 3 s. Biome passed on all seven code files. The first offline Semgrep pass reported a partial parse of a test-only mock. Reusing the imported verifier directly removed that ambiguity. The final scan covered all seven files with zero errors and zero findings.

A separate Node 24.22.1 ESM run used ephemeral Ed25519 pairs and private temporary directories. It exercised all three producer and inspector layouts, including five Darwin assets, three Windows assets and three Linux assets, rejected each unauthorized pin set and refused each changed primary file. This was a local metadata test on one host.

## Deviations from Plan

- **Rule 2. Associated DMG blockmap.** The pinned DMG builder creates an external blockmap by default. Protected Darwin metadata therefore requires both blockmaps. Legacy unsigned fixtures without the DMG blockmap remain valid. The protected publication inventory must include that file and the authenticated resource-manifest copy.
- **Rule 1. Stale delivery and diagnostic controls.** Added checks and regressions for a superseded request, changed download path and malformed values in diagnostics. No additional source paths were needed.
- The coordinator retains project Git operations, central planning records, protected release work and the exact combined `pnpm verify` required before any commit.

## Human prerequisite and remaining gates

The local implementation is complete. DESK-04 remains open. The release owner must independently authenticate the public trust inputs, publisher identities, protected signer policy and evidence roles. The production pin set is intentionally empty. Packaged update authorization and protected release inspection therefore fail closed.

No production key, native signing identity, ticket, download, installed upgrade, external CI or publication was used. Later work must verify authenticated resource contents, OS signatures and notarization, Windows publisher policy, differential and cached bytes at final use, native upgrade and recovery on each target, and the separate transition from unsigned predecessors. The proposed ADR does not close the unsigned deviation.

## Self-Check: PASSED

Verified the eight files, their aggregate digest, the complete local test selections, the scan and typecheck results, and this summary's metadata.
