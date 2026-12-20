---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "16"
subsystem: desktop
tags: [electron, safeStorage, pairing, ed25519, device-link, local-folders]
requires:
  - phase: "08-15"
    provides: Signed challenge exchange, Device Link possession proof and renewal
  - phase: "09-06"
    provides: Supervised daemon launch and offline desktop entry
provides:
  - Protected desktop pairing, targeted upgrades, lost-key replacement and interrupted reply recovery
  - Public-only verification state in the checked onboarding window
  - Independent one-use daemon handoff and authenticated local folder channel
affects: ["08-17", "08-18", "09-09"]
tech-stack:
  added: []
  patterns: [protected pending generation, public verification state, inherited private pipes]
key-files:
  created:
    - apps/local-runtime/src/desktop-identity.ts
  modified:
    - apps/desktop/src/main/config-store.ts
    - apps/desktop/src/main/config-store.test.ts
    - apps/desktop/src/main/enroll.ts
    - apps/desktop/src/main/enroll.test.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/shared/ipc.ts
    - apps/desktop/src/shared/ipc.test.ts
    - apps/desktop/src/preload/onboarding.ts
    - apps/desktop/src/renderer/onboarding/onboarding.ts
    - apps/desktop/src/renderer/onboarding/index.html
    - apps/desktop/src/main/daemon-launch.ts
    - apps/desktop/src/main/daemon-launch.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/local-folders/runtime.ts
    - apps/local-runtime/src/pair.ts
    - apps/desktop/src/renderer/onboarding/styles.css
    - apps/local-runtime/src/testing-signed-device.ts
key-decisions:
  - "Main verifies a protected candidate before the first request and persists the exact review before completion."
  - "Only intact protected metadata and an absent key qualify for lost-key replacement. Store errors block enrollment."
  - "An independent folder channel secret changes at every supervised start. The encrypted folder record namespace stays stable."
requirements: ["DEV-02"]
requirements-completed: []
actuals:
  tokens: 31261
  tasks: 3
  commits: 0
duration: 24min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 16: Protected desktop pairing and supervised restart

**Desktop main now protects an Ed25519 identity, shows the owner a public verification code and checksum, and starts the standalone runtime through a single-use private pipe.**

## Source and scope

The isolated non-Git source starts at the coordinator's combined graph `33c56cf6d1c07a51cd07e39a5934a127052e88f6798344b5a059ce5734b1ba7a`. The 18 existing files originally hashed to `8ee3a99bd53afb1ce69bbb4c79fa5f5ea9d5d9c1c97b0209975cdf406a91ca73`. The 19 final files above hash to `3e9fe9d72cac5f0242d3bf435bfc0f8754cb8c37d7db9e98735ea6ccc11d6531`. Each SHA-256 input consists of sorted relative names followed by NUL, file bytes and NUL. The summary is excluded. The unified diff spans 125,042 characters.

1. **Protected pairing.** The desktop store verifies OS encryption, checks the Linux backend and validates both workspace origins. It serializes atomic updates and reads back protected material before proceeding. Main reuses the shared grant exchange for new devices, legacy upgrades and targeted lost-key replacement. Completion needs a matching device, organization, generation and approval. An ambiguous reply retains the exact encrypted candidate for authenticated read-only recovery. A locked store, a changed device or organization, or a damaged key prevents replacement before network traffic.
2. **Owner comparison.** The checked IPC method accepts typed start, status and cancel actions. Main derives the target and handles duplicate actions, cancellation before commit and window closure. The narrow preload validates public output. The renderer shows the requesting computer, owner comparison information and stable target where applicable. It keeps Settings approval separate and provides keyboard recovery, retry, skip, reconnect and reduced motion. The offline desktop entry remains in place.
3. **Supervised restart.** Descriptor 4 carries a bounded private transfer tied to a fresh child challenge, parent and child process IDs and API origin. The handoff closes its pipe, clears mutable buffers and expires after ten seconds. Descriptor 3 authenticates folder requests with a new independent random secret. Upgrade preserves the existing folder namespace and drops the legacy bearer after promotion. Replacement retains the namespace. The runtime checks known workspace, device and owner coordinates before reusing records. Supervision ignores service credentials even when unpaired. A rejected private launch cannot fall back to a token. Standalone service operation retains its own credential path.

## Verification

All tests used local synthetic identities, disposable homes and a single worker. Node 24.22.1 and pnpm 12.8.1 reused the offline frozen workspace with install scripts disabled. Unit commands ran with `pnpm exec vitest run --project unit --maxWorkers 1`. The rows below overlap and should not be added together.

| Area | Initial failing checks | Passing checks |
| --- | --- | --- |
| Protected store and grant | 3 failed with 13 filtered in 194 ms. The paired set then had 8 failed and 10 passed in 978 ms. | Store 11/11 in 1.16 s. Desktop and terminal pairing 42/42 in 1.67 s. Repeat tracer 18/18 in 2.38 s. |
| IPC and enrollment | 6 failed and 41 passed in 1.54 s | 47/47 in 1.33 s |
| Launch environment and pipe | 5 failed and 52 passed in 790 ms | 57/57 in 700 ms. Additional enrollment and launch checks passed 68/68 in 1.18 s. |
| Real local Node processes | 2 failed in 1.37 s and again in 1.39 s after extending the synthetic verifier | 2/2 in 6.53 s. These targeted runs filtered 207 unrelated cases each. |
| Combined local regressions | No new red expected | 395/395 in 69.24 s. Final 11-file repeat 397/397 in 68.00 s with zero skipped. |

The final command covered `config-store`, `enroll`, `daemon-launch`, `local-folders-ipc`, `supervisor`, `mini-app-security` and shared `ipc` in desktop, plus `daemon`, `device-link`, `pair` and `local-folders/folder-compatibility` in the runtime. A disposable daemon signed twice across a restart. Wrong-generation and unpaired launches stayed disconnected in a home with an existing token. A coding child had no inherited private socket. Separate tests exercised stale challenge, mismatched process, reused folder identity, timeout, interruption and oversized input.

- Both workspace typechecks passed in four seconds using `pnpm --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck`.
- Biome checked all 19 files with zero errors or warnings. Six inherited template-string suggestions remain outside the changed lines. Semgrep 1.178.0 scanned the same 19 files using local rules with zero findings and zero errors. No new stub or skipped-test markers were found.
- In-memory esbuild checks saw 455 main inputs, 250 onboarding preload inputs, three renderer inputs and 564 daemon inputs. Private signing code appeared only in the trusted processes. No synthetic fixture appeared in these graphs.
- A simulated renderer exercised seven flows covering new pairing, upgrade, lost-key replacement, reconnect, locked storage, recovery and skip. These checks included keyboard focus, cancellation and the reduced-motion rule.

## Deviations from Plan

1. **[Rule 2] Shared security boundary.** With coordinator approval, `desktop-identity.ts` centralizes private validation and transfer. `pair.ts` reuses the grant transport for the protected desktop candidate. `local-folders/runtime.ts` separates channel authentication from the persistent record namespace and checks the expected subject. These changes address T-08-16-01.
2. **[Rule 2] Accessible comparison and independent verification.** The coordinator approved `styles.css` to preserve keyboard access and scrolling and `testing-signed-device.ts` to exercise desktop signatures through the existing independent verifier. The sender checks, narrow schema and preload validation address T-08-16-02.
3. **Local execution.** The coordinator reserved combined graph integration, shared planning records and any commits. This isolated snapshot has no Git history. The recorded source hashes and test results identify this cut. No package, service or deployment changes were made.

## Open qualifications

The OS store used a synthetic cipher in local tests. Real OS-backed storage, packaged Electron, native folder helpers and platform-specific inherited descriptors require the coordinator's qualification run. The simulated renderer cannot establish packaged navigation or native keyboard behavior. No external provider, production account, live migration or external CI was used. Run `pnpm verify` on the exact combined tree before any commit. DEV-02 remains a phase-level verification item.

## Self-Check: PASSED

The summary frontmatter parsed successfully. All 19 declared source paths exist, the recomputed SHA-256 matches the frozen candidate and the summary contains no absolute host paths.
