---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "19"
subsystem: api
tags: [work-zone, devices, skills, postgres, garage]
requires:
  - phase: "08-17"
    provides: Current device authority on the HTTP and socket paths
provides:
  - Real paired clients for existing Work Zone test suites
  - Bundle authorization before storage access and at response handoff
affects: ["08-21", "08-27", "09-14", "10-01"]
tech-stack:
  added: []
  patterns: [per-stack test handles, short authorization transactions, immutable object checks]
key-files:
  created:
    - apps/api/src/modules/device/device-transports.int.test.ts
  modified:
    - apps/api/src/checkout-trace.int.test.ts
    - apps/api/src/device-link-auth.int.test.ts
    - apps/api/src/modules/device/capabilities.int.test.ts
    - apps/api/src/modules/device/checkout-negotiation.int.test.ts
    - apps/api/src/modules/device/command-replay.int.test.ts
    - apps/api/src/modules/device/drain.int.test.ts
    - apps/api/src/modules/device/protocol.int.test.ts
    - apps/api/src/modules/device/resume.int.test.ts
    - apps/api/src/modules/device/runtime-self-update.int.test.ts
    - apps/api/src/modules/device/signed-exchange.int.test.ts
    - apps/api/src/modules/device/socket-proof.int.test.ts
    - apps/api/src/modules/identity/jwt.int.test.ts
    - apps/api/src/modules/local-folders/folder-compatibility.int.test.ts
    - apps/api/src/modules/model-proxy/auth.int.test.ts
    - apps/api/src/modules/model-proxy/openai.int.test.ts
    - apps/api/src/modules/skills/audience.int.test.ts
    - apps/api/src/modules/skills/bundle.ts
    - apps/api/src/modules/skills/index.ts
    - apps/api/src/modules/work-session/bot-dispatch.int.test.ts
    - apps/api/src/modules/work-session/file-transfer.int.test.ts
    - apps/api/src/modules/work-session/settings.int.test.ts
    - apps/api/src/modules/work-session/skills-bundle-routes.int.test.ts
    - apps/api/src/modules/work-session/skills-bundle-routes.ts
    - apps/api/src/modules/work-session/skills-refresh.int.test.ts
    - apps/api/src/modules/work-session/skills-view.int.test.ts
    - apps/api/src/modules/work-session/turn-mode.int.test.ts
    - apps/api/src/testing-device-grant.ts
    - apps/api/src/testing-device.ts
    - apps/api/src/testing-memory-growth.ts
    - apps/api/src/testing-workzone.ts
    - apps/api/src/workzone.int.test.ts
key-decisions:
  - "Only the test peer resolves an in-memory device handle. Every signed request and connection uses the real protocol."
  - "Capture the authorized object and digest in a short transaction, read outside locks, then verify both against the current session and device before sending."
actuals:
  tokens: 32851
  tasks: 2
  commits: 0
duration: 34min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 19: Signed Work Zone clients and skills bundle delivery

**A registered device signs the connection challenge and can fetch its own bundle while its key, permissions and session still match.**

## Implementation

1. Pairing fixtures enroll through the supported grant flow. A server-scoped registry resolves an opaque handle for the test client and clears it on shutdown. Explicit older clients still exercise their negotiated protocol. The proxy tests prove that a genuine device access token is valid for the live device before checking that it is refused as a model credential.
2. The bundle route resolves the owning session and bundle before reading and again at response handoff. The second read requires the same object key and digest. Both transactions use the original device identity and check its deadline after any waits. Storage I/O holds no database lock. A two-API fixture exercises removal and replacement after admission and after bytes have arrived. It also covers loss of permission, detachment, restart and the absence of synthetic markers from diagnostics.

## Verification

The [plan](08-19-PLAN.md) gives the commands. Integration runs used one worker with disposable local services. Counts describe overlapping selections.

- The first signed-device assertion failed on the legacy fixture. The four tracer suites passed 57/57 in 59.64 s and again in 66.12 s before expanding.
- All six delayed requests initially released bytes. The corrected four-suite selection passed 53/53 in 81.29 s after moving the baseline audit measurement past credential issuance.
- Two corrected ownership and identity suites passed 33/33 in 44.40 s. Eight compatibility and checkout suites passed 50/50 in 118.42 s. The turn-mode and runtime update pair passed 33/33 in 37.90 s.
- The final joined run passed all 110 cases in the eight planned suites in 136.43 s with no skips.
- API typechecking passed. Biome checked 32 files with one existing style suggestion in the folder compatibility fixture. Semgrep 1.178.0 parsed all 32 with zero findings or errors.

## Deviations from plan

- [Rule 3] Migrated direct fixture callers, including memory, skills, replay and dispatch. Isolated earlier protocol tests, separated the sponsor from the owner where suspension must leave the device online and spread signed approvals across distinct owners and fresh test stacks. The application review limit remains unchanged.
- [Rule 2] Split bundle lookup from storage I/O in the skills module. A late session change now prevents delivery even if the device remains valid.
- The coordinator freezes non-Git execution snapshots and runs repository verification on the combined tree before any commit. The source digest covers 32 files, including the additional callers.

## TDD Gate Compliance

Both tasks have recorded failing and passing runs. Commit history is pending combined verification.

## Remaining work

The separate transfer, browser and folder paths belong to 08-21 and 08-27. This result does not close DEV-02 or DEV-03.

## Self-Check: PASSED

Source SHA-256 `5020fe84c247a9933bb35c768853c7263e8469a664d500fddc9397c2cbab630b` against the frozen 08-17 parent. No new packages, production routes, schema changes or skipped plan tests.
