---
phase: 09-desktop-shell-and-adapter-hardening
plan: "39"
status: complete
scope: software
verification: local-only
subsystem: desktop
tags: [release, authenticated-handoff, desktop, work-zone]
requires:
  - phase: 09-36
    provides: Protected workflow, native handoff measurement and installed issuance checks
  - phase: 09-37
    provides: Separate desktop evidence classes and downstream ownership
provides:
  - One approvedReleaseProvider lookup for six protected roles
  - Private digest-only signing and immutable transfer clients
  - Distinct desktop and Work Zone evidence readers and single-use writes
affects: ["09-41", "09-44", "12-37"]
tech-stack:
  added: []
  patterns: [signed request-bound receipts, independent release review, permit-scoped native publisher]
key-files:
  created:
    - apps/desktop/scripts/release-provider.mjs
    - apps/desktop/scripts/release-roles.mjs
    - apps/desktop/src/main/release-provider.test.ts
  modified:
    - apps/desktop/scripts/release-gate.mjs
    - apps/desktop/src/main/release-gate.test.ts
key-decisions:
  - Keep the production adapter list private and empty pending independent approval.
  - Bind each observation to a release ID and exact reviewed inputs before allowing a read or write.
  - Keep the native publisher private to a preflight permit and outside the public signer methods.
requirements: [DESK-04]
requirements-completed: []
actuals:
  tokens: 20918
  tasks: 3
  commits: 0
duration: "19 min"
completed: "2026-12-18"
---

# Phase 09 Plan 39: Protected desktop release clients

The protected release gate checks the workflow and authorized build for every operation. The local software checks use only ephemeral keys, synthetic data and in-process test peers. Production has no approved release adapter or pin. DESK-04 remains open.

## Tasks and handoffs

1. The signer exposes only `manifestPolicy` and `signDigest`. A fresh nonce, a bounded deadline and a pinned peer signature tie each response to the exact request. The peer must authenticate the protected caller and compare the immutable source and approved digest independently on every call. The existing producer checks the signature and final measurements. Plan 09-41 can call `await nativePublisherFor(permit)` in `release-provider.mjs` for the exact opaque result of `prepareRelease`. The packager should call `abortRelease(permit)` on early exits. Sealing and publisher failures invalidate the permit.
2. The sender transfers exact allowlisted names in bounded chunks after sealed inventory verification. Only the trusted peer can claim one private immutable object for that invocation and coordinate. The receiver authenticates the inventory independently of the writer. File identity, size, SHA-512 and the signed release are checked again. The draft comparison covers sixteen assets, the source installer and the checksum file.
3. The installed role alone obtains the local observer and submits desktop evidence after live issuance checks. Review recomputes each transition and reads its authenticated record. Plan 12-37 can call `await approvedReleaseProvider("work-zone-signed-acceptance", context)` in `release-gate.mjs` with the frozen `signedArtifactContext` including the release ID. Its only methods are `withInstallation(context, callback)`, `signedPredecessor(context)`, `authenticatedRecord(transition)`, `canonical(coordinate, releaseId)` and `record(context, issued)`. The reader requires an independently reviewed desktop record. A successful host callback can submit a separate Work Zone report once.

## Focused verification

The local runner used one Vitest unit worker, zero retries, no file parallelism and the shared admission slot. The groups overlap.

| Selection | Initial result | Final result |
| --- | --- | --- |
| Provider, gate, release proof | 5 failed, 25 passed. The initial gate lacked the lookup and a working protected path. The later native permit test failed separately, with 10 passing. | 50 passed in 4.29 s |
| Provider, gate, package security, update manifest | 4 failed, 85 passed. Staging and publication lacked their role adapters. | 103 passed in 9.44 s |
| Provider, gate, installed upgrade, installed recovery | 9 failed, 60 passed. Roles were missing and the release ID was checked too late. | 70 passed in 6.64 s |

The first tracer passed 31/31 twice before transfer expansion. After the permit clarification it passed 37/37 twice. The final combined seven-file selection passed 137/137 in 11.01 s. There were zero skips in these final checks. Desktop `tsc --noEmit -p apps/desktop/tsconfig.json` and Biome on the five paths passed. The tests use synthetic package inspectors for the signer path and an isolated issuance check for the positive write test. A separate test checks the real observer refuses copied evidence. No protected record was issued.

## Source identity

Verification used an isolated copy of the source. Work began at 2026-12-17T23:55:59Z and the final seven-file run finished at 2026-12-18T00:14:49Z.

The two original paths had SHA-256 `1ae15cf6206a616f7036a0b93844c94b46576d11decf9fe40a60f4a6178163e3` (gate) and `82e6ebaf54325b4a94afd6681af7089787a937cf8e0181a3957f9d8a4ce43451` (gate tests). The five final paths have aggregate SHA-256 `70bdc1d0fa18aaffbf889ab0f3e49747f0ec07cafd7e41f3f3a6d03ef8313063`, computed from sorted relative names, NUL, raw bytes and NUL. The summary is excluded. The token estimate uses unified diff character count divided by four, rounded up.

## Deviations from Plan

The coordinator owns integration, global planning records and the exact combined local `pnpm verify` before committing. This disposable projection has no Git commits. The additional permit regression covers the updated plan 09-39 Task 1 interface for 09-41.

**Rule 1. Bind direct adapter use to the gate.** A follow-up regression failed with 22 earlier cases passing. A caller could supply the initial adapter implementation with its own validation callbacks. The adapter now resolves the actual gate functions by static import and checks the original permit map. A copied coordinate cannot acquire native publisher access. The production registry stayed empty throughout.

## Outstanding operator qualifications

- Approve the public release pins, target and version ranges, revocation rules and publisher identities independently.
- Approve private adapters and their receipt pins, protected runner isolation and identity checks, immutable source and digest approvals, write-once storage and immutable publication.
- Verify macOS Developer ID signing, notarization, stapling and distribution on the signed arm64 build.
- Verify Windows publisher, timestamp, per-user setup and uninstaller on the signed x64 build.
- Verify both signed Linux x64 deliverables and their separate automatic and manual paths.
- Observe a served signed predecessor upgrade, six recoveries, independent continuity and final review on each target.
- Observe Work Zone on each approved installed target under independent review. The local checks establish no native qualification or release acceptance.

No production credentials, native signing, installations, services, publication, external CI or production network activity were used.

## Self-Check: PASSED

Confirmed the five source paths and the original and final digests. Verified all three focused groups, the combined selection, the typecheck, Biome and this summary. No commits were made in the projection.
