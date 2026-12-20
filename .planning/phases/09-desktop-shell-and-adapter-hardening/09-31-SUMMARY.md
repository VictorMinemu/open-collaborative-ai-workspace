---
phase: 09-desktop-shell-and-adapter-hardening
plan: "31"
subsystem: desktop
tags: [macos, packaging, electron, updates, rollback]
requires:
  - phase: "09-10"
    provides: Pinned standalone runtime and private detached helper
  - phase: "09-29"
    provides: Archive, executable, fuse and external resource checks
  - phase: "09-30"
    provides: Independent target and final release metadata verification
provides:
  - Protected macOS arm64 signing and distribution sequence with explicit approval gates
  - Publisher, notarization and quarantine checks during staging and before both renames
  - Verified control and daemon helper bytes before embedding
affects: ["09-32", "09-34", "09-35", "09-36", "09-37"]
tech-stack:
  added: []
  patterns: [immutable release inputs, private staging, checked two-rename rollback]
key-files:
  created:
    - apps/desktop/build/entitlements.mac.plist
    - apps/desktop/scripts/mac-release.d.mts
    - apps/desktop/scripts/mac-release.mjs
    - apps/desktop/src/main/mac-release.test.ts
  modified:
    - apps/desktop/scripts/build.mjs
    - apps/desktop/scripts/package.mjs
    - apps/desktop/src/main/mac-swap-helper.ts
    - apps/desktop/src/main/mac-swap.test.ts
    - apps/desktop/src/main/mac-swap.ts
    - apps/desktop/src/main/mac-update.test.ts
    - apps/desktop/src/main/mac-update.ts
    - apps/local-runtime/scripts/build-bundle.mjs
    - apps/local-runtime/scripts/build-folders.mjs
key-decisions:
  - "Keep the upstream runtime and license pins in ADR-0082. Sign the publisher-owned helpers before calculating their final digests."
  - "Require reviewed publisher and feed authorities before building a protected Mac release."
  - "Require a valid ticket, Gatekeeper acceptance and a preserved quarantine marker before installing."
requirements: ["DESK-04"]
requirements-completed: []
actuals:
  tokens: 21723
  tasks: 2
  commits: 0
duration: "18 min"
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 31 · macOS release and update checks

**The protected build checks the publisher before packaging and produces the update ZIP only after app stapling. The detached helper checks the approved app again before each rename and restores the previous installation if the second step fails.**

## Scope and revision

The coordinator supplied graph-0929 at SHA-256 `f60553d171bc8cbf1219b666bc827edcab7cc15e295040089072d0155d5c94e4`. The 09-10, 09-29 and 09-30 summaries were present. This record covers the local work in the isolated source copy. DESK-04 remains open.

| Input | Paths | SHA-256 |
| --- | ---: | --- |
| Planned sources | 10 | `39940f03bb097038d68c4b213162732a0ce160a1f2d51914ac1a422e7c815bb8` |
| Approved additions | 3 | `42b3411ecbb0ffb06e0b0fd3bf4cb64ed67f1ed3d4904497b914e5094da96d81` |
| Candidate 1 | 13 | `30cc38a42b7b31ef2dae4b79406fe678e749e036940c6383e3065ea8ebd6cd59` |

The source digest covers each sorted relative name, a zero byte, its file bytes and a final zero byte. It excludes this summary. The private per-file manifest has SHA-256 `15b08b6627f76d626d032023946dfcee39d575ca12faecb0fa690004d9ce845c`. The realized source diff measured 86,890 characters. The coordinator owns the combined tree, global planning records, verification and commits.

## Task 1 · Order signing and distribution

- Keep ordinary packaging separate. A protected Mac request requires the reviewed native signing provider, matching approved Team ID and independent release trust. The production authorities are empty. A direct call to the production selector refused the unprovisioned target before build work.
- Recompute the final signed control, checkout and folder helper bytes and metadata before embedding them. Verify excluded helpers before the outer application build and again against the sealed resource inventory. The pinned builder handles nested signing and the outer app. Require timestamped Developer ID, hardened runtime, JIT and microphone access for the app, and JIT only for inherited entitlements.
- Require a strict signature and runtime check, an accepted notarization result, a valid stapled ticket and a platform assessment. The submission ZIP is temporary. Build the final ZIP from the stapled app, sign and staple the DMG separately and generate both blockmaps from the final payloads. Recheck the sealed archive, executable, resource manifest and all measured files. Only the independent 09-30 signer can authorize the resulting feed.
- The sequence follows [Apple's notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow) and [Developer ID requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/). The builder checks used the local 26.16.1 sources and [corresponding configuration documentation](https://github.com/electron-userland/electron-builder/blob/electron-builder%4026.16.1/website/docs/mac.md).

## Task 2 · Revalidate and recover

- Reuse a prepared stage only for the same unchanged download. Keep the existing independent ZIP proof and idle hold. Require the expected stable version, bundle ID, strict nested signature, approved Team ID, daemon, framework links, standalone Node, stapled ticket, Gatekeeper acceptance and quarantine marker. The installer never clears quarantine.
- Pass the helper a digest binding the original installation, private stage, signed code and quarantine decision. The helper selects its own approved publisher. It waits for both processes, reassesses the target before each rename and restores the original on interruption. It refuses to relaunch an unrelated replacement. The result stays path-free.
- The unpackaged loopback rehearsal can still extract a development app and prepare the private helper. It receives no install authorization. Disk images, translocated copies and unwritable destinations retain the manual flow.

## Local verification

The two plan selections ran with one worker on 2026-12-15. The combined repeat finished around 19:23 UTC. All unfiltered final cases executed.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/mac-release.test.ts apps/desktop/src/main/package-security.test.ts apps/desktop/src/main/update-manifest.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/mac-update.test.ts apps/desktop/src/main/mac-swap.test.ts apps/desktop/src/main/app-update.test.ts apps/desktop/src/main/platform-updater.test.ts
pnpm --filter @ocw/desktop --workspace-concurrency=1 run typecheck
```

| Check | Passed | Failed | Time |
| --- | ---: | ---: | ---: |
| Tracer before the build gate | 57 | 1 | 4.19 s |
| Tracer with the signing command cases before implementation | 57 | 14 | 3.57 s |
| First tracer pass | 71 | 0 | 3.57 s |
| Expanded tracer and repeat before task 2 | 73 each | 0 | 3.62 s and 3.90 s |
| Staging and swap before new checks | 149 | 11 | 1.20 s |
| First staging run with a noncanonical temp alias | 152 | 16 | 1.24 s |
| Staging with canonical fixture paths | 168 | 0 | 1.18 s |
| Follow-up regressions across seven files | 239 | 4 | 4.78 s |
| Final release selection, three files | 74 | 0 | 3.64 s |
| Final update selection, four files | 169 | 0 | 1.22 s |
| Candidate 1, both selections together | 243 | 0 | 4.41 s |
| Candidate 1, same seven files repeated | 243 | 0 | 4.76 s |

The first assertion showed no publisher check before the build. The old swap reported success for both simulated failed assessments. The final four regressions covered the directory-only update settings, their absence during inspection, a newly verified ZIP of the same version and a changed installation at relaunch. A preliminary name-filtered diagnostic isolated the two configuration failures and one passing case in 0.41 s. It excluded 71 cases by name and supplied no acceptance evidence. The full selections had zero skips.

The desktop typecheck passed twice. Biome checked the 12 supported source files without diagnostics. Node syntax checks passed for five scripts. An independent plist read found exactly the two expected application permissions. The macOS archive tests used real local ZIP creation and extraction of inert data. Signing, publisher checks, ticket responses and Gatekeeper outcomes used dry doubles. Disposable directories exercised the real file moves and rollback, including the prior bundle retained after rollback failure.

## Deviations and corrections

- **Rule 2.** [ADR-0082](../../../docs/adr/0082-standalone-desktop-runtime.md) requires the upstream Node signature and exact executable and license bytes. Re-signing Node would invalidate those pins. The coordinator confirmed that the upstream bytes must stay intact. The protected build checks the existing signature and pinned bytes. A different signed runtime needs independent approval and matching pins first.
- **Rule 2.** The approved additions were the desktop build script, the local runtime bundle script and the release module declaration. The desktop and daemon both embed helper data. A shared pre-embed callback supplies final metadata before either bundle reads it. The runtime script matches the 09-32 input at SHA-256 `a5fe653f599e942d3e355ae96b4e61748af5b7633f5edeaa0a0408bead32935b`.
- **Rule 1.** The pinned builder skips its update configuration for a directory-only Mac target. The protected build supplies the exact canonical app update file before signing and verifies its bytes on output. The fixture now resolves the real temporary directory before testing identity checks.
- **Test scope.** The previous Darwin unit fixture invoked an ad hoc signer. The replacement preserves real ZIP and symlink checks with inert bytes and exercises a simulated ad hoc denial. Real signing belongs to a separate protected runner.

## Open qualifications

- The coordinator will run `pnpm exec vitest run --project unit apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts` on the combined graph. The separate isolated `pnpm --filter @ocw/desktop package:mac` and Electron checks also remain with the coordinator. Require `pnpm verify` on the exact combined tree before any commit.
- No independently approved publisher, release pin, signing provider or notarization principal was available. Protected distribution and production replacement stay unavailable. No signing account, native signer, installed app, external CI, publication or deployment was used.
- Verify the real arm64 nested signatures, app and DMG tickets, final hashes, entitlement behavior, Gatekeeper and quarantined first launch. Confirm that the actual download preserves quarantine and the destination has a supported native ticket verifier. Missing quarantine or a failed verifier stops installation. Check dictation consent and Keychain continuity on the target.
- Record the first transition from an ad hoc installation independently. Exercise a signed predecessor to signed successor, daemon hold, helper exit, interruption, rollback and restart on a disposable native installation. File fixtures do not prove recovery after power loss or a killed helper.

## Self-Check: PASSED

All 13 named source files exist, match the sorted per-file manifest and reproduce the candidate digest. The phase-local summary records the complete source list, red and green outcomes and pending native checks. No source stub or skipped test was added. Git and shared planning state remain under coordinator control.
