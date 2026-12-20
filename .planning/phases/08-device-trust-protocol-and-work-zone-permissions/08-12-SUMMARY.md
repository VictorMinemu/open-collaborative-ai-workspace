---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "12"
subsystem: local-runtime
tags: [device, ed25519, systemd, launchd, service]
requires:
  - phase: "08-05"
    provides: Device generation and recovery rules
  - phase: "08-08"
    provides: Deployment-bound Ed25519 signers and proof contracts
provides:
  - Protected service signer interface with recoverable activation and retirement
  - Account-bound service rendering and protected identity fallback controls
  - Synthetic restart, same-account child and handover coverage
affects: ["08-14", "08-15", "08-18", "08-20", "08-25", "08-26"]
tech-stack:
  added: []
  patterns: [injected protected provider, revision checks, opaque service reference]
key-files:
  created:
    - apps/local-runtime/src/device-key-store.ts
    - apps/local-runtime/src/device-key-store.test.ts
  modified:
    - apps/local-runtime/src/config.ts
    - apps/local-runtime/src/service/systemd.ts
    - apps/local-runtime/src/service/systemd.test.ts
    - apps/local-runtime/src/service/launchd.ts
    - apps/local-runtime/src/service/launchd.test.ts
    - apps/local-runtime/src/service-env.ts
key-decisions:
  - "Require a trusted supervisor to supply the protected provider. Unqualified accounts or providers cannot prepare or reopen a signer."
  - "Recheck key authorization when opening a generation and on every signature. Keep recovery coordinates in the protected record."
  - "Permit a UUID reference in local configuration. Its presence disables legacy bearer lookup."
requirements: ["DEV-02"]
requirements-completed: []
coverage:
  - id: D1
    description: Service restart, pending generation recovery, account checks and child isolation in a temporary Linux profile
    requirement: DEV-02
    verification:
      - kind: unit
        ref: apps/local-runtime/src/device-key-store.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/service/systemd.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Restricted LaunchAgent profile, provider lock, replacement, service environment and updater handover in the injected harness
    requirement: DEV-02
    verification:
      - kind: unit
        ref: apps/local-runtime/src/device-key-store.test.ts
        status: pass
      - kind: unit
        ref: apps/local-runtime/src/service/launchd.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 11768
  tasks: 2
  commits: 0
duration: 13min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 12: Protected service device signers

**A service with an authorized provider can recover its pending key, reopen its activated identity after a simulated restart and withhold signing authority from a coding child. Native qualification remains open.**

## Source and scope

The coordinator supplied the isolated local snapshot with 08-05 and 08-08 frozen. SHA-256 over the six existing inputs was `b9a2a77fb029164cb704a70cba8356dadfd217c3c94a6d60abf106ac2baf8238`. The eight final paths in the front matter hash to `de45833be44dbd74b3fe3c3b171024e6cdce9203e84e400cb2be35d2ec7333fd`. Each digest uses sorted repository-relative names followed individually by NUL, file bytes and NUL. The realized unified diff spans 47,071 characters. The summary is excluded.

1. The Linux tracer binds a reference to origin, client, manager, account and UID. The provider publishes a pending generation before approval, preserves the public recovery coordinates and compares revisions on activation. Only a matching confirmed binding can be promoted. An interrupted reply can be reconciled. After a signed reconnect the caller can retire the previous application-owned generation. External keys stay with their owner.
2. The LaunchAgent profile requires an account-bound restricted Keychain helper. The service renderers check a provider-issued binding. Systemd may receive an encrypted credential name. The plist excludes signing material. The service environment filters signer inputs and credential directory hints. The injected manager and updater retain the established handover behavior.

## Verification

All tests used one local worker, synthetic identities and disposable roots. The final combined run is the count of unique tests. Individual checks overlap.

| Check | Result | Duration |
| --- | --- | --- |
| Linux tracer before implementation | Missing store module and one failed renderer assertion, 17 passed | 1.16 s |
| Linux profile and configuration controls before fixes | 4 failed, 21 passed | 1.18 s |
| Tracer and mandatory repeat before expansion | 25/25 twice | 1.37 s and 1.63 s |
| Restricted profile, locked handles and rendering before fixes | 7 failed, 84 passed | 2.43 s |
| Service environment before filtering | 1 failed, 90 passed | 2.47 s |
| First combined green run | 174/174 | 4.53 s |
| Entry opens while signing is denied, before fix | 1 failed, 14 passed | 1.28 s |
| Final combined unit run | 176/176 in 10 files, zero skipped | 4.09 s |
| Task 1 repeat | 33/33 in 2 files | 1.33 s |
| Task 2 repeat | 93/93 in 4 files | 1.97 s |
| Configuration, handover, pairing, desktop store and signer repeat | 65/65 in 5 files | 1.72 s |
| Plan verification set for configuration, handover and key storage | 51/51 in 3 files | 2.30 s |
| Validation K pairing and desktop storage controls | 17/17 in 2 files | 1.26 s |

Local Runtime TypeScript passed through the shared typecheck lock. Biome passed on all eight sources. The offline Semgrep 1.178.0 scan covered eight files with zero findings and zero errors.

## Threat controls and deviations

- T-08-12-01. The production Codex child launch path ran a disposable executable as the same user. It could read the fixture ciphertext. It could not sign with it and inherited no private descriptor, credential environment or slot identifier in arguments. The fixture supervisor alone retained the wrapping key. Diagnostics exclude provider messages.
- T-08-12-02. Missing protection, wrong account, mismatched deployment or fingerprint, conflicting activation, lock and failed storage deny access. A protected reference blocks legacy bearer fallback. The trusted provider must enforce authorization atomically during signing.
- Rule 1. Tests exposed a previously opened handle remaining usable after lock and a readable entry whose authority denied signing. The store now checks authorization before returning a handle or credential and again on every signature. A separate control preserves externally managed keys during retirement.
- Rule 3. A baseline scanner parse issue in the assigned LaunchAgent test was reproduced against the original source. An equivalent line filter preserved the assertion and allowed the scan to cover the file.

## Remaining gates

| Service profile | Condition for use | Native evidence |
| --- | --- | --- |
| systemd user and system | Encrypted credential protected by a restricted helper or a separate non-root execution UID | Open for each profile |
| macOS LaunchAgent | Restricted Keychain signer under the authorized account | Open |
| Other supervisor | Independently protected restricted signer | Open |

A raw same-account credential, root service, generic Keychain access or absent provider is unsupported. No native provider was installed or selected. No real credentials, service registrations or host controls were used. The simulations cannot establish native reboot, locked-store behavior, rejected child access, authorized restart or revocation. Each needs observation on an approved disposable target. CLI pairing and connection adoption remain downstream work. DEV-02 stays open.

The coordinator owns combined validation and shared planning updates. The configuration tests initialized repositories only in disposable fixtures. The workspace had no Git operations, installs or external CI. The exact combined tree must pass `pnpm verify` before any commit.

## Self-Check: PASSED

The eight declared files exist, the two new files are included in the source digest, and the automated checks above passed. Native evidence is tracked separately.
