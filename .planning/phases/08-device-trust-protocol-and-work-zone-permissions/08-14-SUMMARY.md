---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "14"
subsystem: device
tags: [pairing, device-code, ed25519, settings, recovery]
requires:
  - phase: "08-09"
    provides: Proof-bound device grants, immutable signed reviews and authenticated recovery
  - phase: "08-11"
    provides: Device lists scoped by organization, user and session, and owner revocation controls
  - phase: "08-12"
    provides: Account-qualified protected provider with pending and active generations
provides:
  - Signed terminal approval with proof of possession, lost-response recovery and explicit lost-key replacement
  - An owner review bound to the current sign-in, device, organization and key generation
  - Private browser coverage for terminal and owner interactions at two widths
affects: ["08-15", "08-17", "08-18", "08-22", "08-25"]
tech-stack:
  added: []
  patterns: [protected pending slots, immutable approval, single-use decisions, private test output]
key-files:
  created: []
  modified:
    - apps/local-runtime/src/pair.ts
    - apps/local-runtime/src/enroll.ts
    - apps/local-runtime/src/pair.test.ts
    - apps/local-runtime/src/cli.ts
    - apps/local-runtime/src/cli.test.ts
    - apps/web/lib/workzone-queries.ts
    - apps/web/components/settings/pair-approve-dialog.tsx
    - apps/web/components/settings/pair-approve-dialog.test.tsx
    - apps/web/components/settings/devices-settings.tsx
    - apps/web/components/settings/devices-settings.test.tsx
    - e2e/tests/headless-pairing.spec.ts
    - e2e/support/pairing.ts
    - apps/local-runtime/src/fake/fake-runtime.test.ts
    - e2e/tests/work-zone.spec.ts
    - e2e/support/work-zone-device.ts
    - apps/web/lib/api.ts
    - e2e/playwright.config.ts
key-decisions:
  - "Require the protected authority before contacting the workspace. Only a trusted explicit key-loss signal enables replacement."
  - "Keep approval codes out of the query cache and mutation cache. Echo the complete immutable owner review."
  - "The terminal confirms signed completion. A similar display name is insufficient evidence for a signed device."
requirements: ["DEV-02"]
requirements-completed: []
actuals:
  tokens: 48165
  tasks: 3
  commits: 0
duration: 27min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 14: Owner-approved device pairing

**A protected terminal now proves the same key the owner reviewed in Settings. Recovery requires a fresh proof against the saved request. Replacement preserves the device ID and advances one generation.**

## Source and scope

This local snapshot includes the frozen 08-09, 08-11, 08-12 and 09-38 changes. Its original 17 source files hashed to `af71d3e00e44937d2b6e5f15acf0229dc04abe60b7d44774a6554f7bd138413a`. The final files in the front matter hash to `8ccdf112919bb831baeb68602c90b8674eda45cda325c0292f8d4ed8ff597b30`. Both digests use SHA-256 over sorted relative names, each followed by NUL, file bytes and NUL. The summary is excluded. The unified diff spans 192,658 characters.

1. **Terminal.** `pair.ts` prepares and reopens the protected candidate before requesting a grant. It checks the API origin, client, intent, target and challenge, waits before the first poll, increases the interval permanently on throttling and backs off on timeout. It saves recovery coordinates in the protected provider before completion. A lost response requires a new read-only proof with that key. `cli.ts` offers explicit upgrade and lost-key replacement for a saved device. `enroll.ts` routes typed entry through fresh approval and atomically publishes only public metadata and an opaque local reference. Existing unrelated settings survive.
2. **Settings.** `workzone-queries.ts` bounds each lookup and one-use decision to an authenticated organization, member and session. The request stays local to the open dialog. The scoped list checks current ownership, name and revocation for a target. The API rechecks the exact approved generation and fingerprint under lock. `pair-approve-dialog.tsx` displays the original machine separately from the chosen name, the organization, intent, code, candidate checksum and the target when present. Replacement includes the previous checksum, both generations and the immediate effect on prior access. `devices-settings.tsx` consumes deep links without granting access and removes the generated-code shortcut. The prior independent revoke dialog remains in place.
3. **Fixtures.** The fake runtime exercises typed entry and refusal of legacy-only replies. The private browser suite drives the terminal with temporary in-memory Ed25519 slots against the actual workspace, with the genuine owner, an unrelated administrator and a second organization. It checks lost-reply recovery, single-use decisions, expiry, denial, keyboard operation, replay and an open stale replacement. The guarded database assertion returns a boolean for the exact ID, owner, organization, generation, fingerprint and absence of a legacy hash.

## Verification

Counts overlap across focused runs. Red runs below are the expected failures before implementation. The final runs used one worker and no skipped cases.

| Check | Red | Green |
| --- | --- | --- |
| Protected pairing | 16 failed, 6 passed in 996 ms | 22 passed in 1.02 s before two additional refusal cases |
| CLI enrollment | 5 failed, 1 passed, 37 outside the filter in 2.89 s | Full pairing and CLI tracer 67/67 in 52.20 s and 67/67 in 53.75 s |
| Owner review and device settings | 24 failed, 24 passed in 2.63 s | 48/48 in 1.87 s, expanded web API and query suite 85/85 in 2.61 s |
| Fake enrollment | 2 failed, 44 outside the filter in 892 ms | Fake runtime and terminal 70/70 in 6.08 s |
| Control K | Covered by the protected pairing red run | Terminal and desktop configuration store 32/32 in 1.21 s |
| Private Playwright configuration | Capture protection absent | Focused and unfiltered configuration checks both passed. Listing discovered five pairing tests and the Work Zone journey per width, plus setup. |
| Wider unit regression | Covered by the CLI, enrollment and protected key red runs | 213/213 in 56.47 s across eight files, including setup, configuration, device signer, key store and desktop configuration |
| Device grant integration | Existing API suite against disposable PostgreSQL and Redis | The focused run was queued for the shared slot at capture. The coordinator records the result and integrated rerun separately. |
| Browser execution | Existing generated-code journey retired | Pending in the coordinator's isolated two-width wave. No browser pass is asserted here. |

Local runtime, web and browser-project TypeScript checks passed on the 17-file cut. Biome reported four existing template-literal suggestions in the unrelated scratch switch, no errors or warnings. Semgrep 1.178.0 using the local rules scanned all 17 sources with no finding or error. A scan of added lines found no stubs or skipped tests.

## Deviations and remaining qualification

- **Rule 2, sensitive output.** The coordinator authorized two extra paths. `apps/web/lib/api.ts` applies the established no-store, no-redirect and no-referrer controls to pairing requests. `e2e/playwright.config.ts` selects private output and the existing numeric reporter for pairing and unfiltered runs. Traces, screenshots, recordings and error attachments must remain disabled for pairing.
- **Rule 3, existing daemon fixtures.** The coordinator authorized `e2e/support/work-zone-device.ts` and the enrollment setup in `e2e/tests/work-zone.spec.ts`. These compatibility journeys explicitly prepare disposable unbound homes through the legacy API. They never retry a failed signed attempt with a bearer. Only the compatibility fixtures retain their synthetic legacy credential in a private temporary file. The protected terminal never writes one.
- The protected supervisor is a trusted injection point. This plan used synthetic provider slots. No native platform provider, signed service reconnect or live rollout is qualified here. An unsupervised fresh pairing stops before contacting the workspace. The service setup and reconnect checks must be repeated after signed admission is wired.
- All work stayed in the coordinator's private non-Git snapshot. No installs, external CI, real identities, user services, commits, staging, pushes or central planning updates were performed by this executor. The coordinator owns the integrated browser evidence and the independent integration-test correction. Require `pnpm verify` on the exact combined tree before committing. DEV-02 remains open across its dependent plans.

## Self-Check: PASSED

The GSD reader confirmed the phase, plan and status. All 17 source paths exist and match the recorded digest. The summary contains no host paths. Database and browser results remain separate wave checks.
