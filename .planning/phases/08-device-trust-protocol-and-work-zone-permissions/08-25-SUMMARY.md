---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "25"
subsystem: local-runtime
tags: [desktop, service, recovery, device-link, operator-proof]
requires:
  - phase: "08-24"
    provides: Signed-only daemon connection and supervised recovery
  - phase: "09-12"
    provides: Independently checked checkout companions for service bundles
provides:
  - Supervised desktop and local-folder channel restart checks
  - A headless rehearsal with private output and a distinct unavailable result
affects: [08-26, 09-37, 10-01]
tech-stack:
  added: []
  patterns: [source-bound fixtures, owner review, private aggregate results]
key-files:
  created:
    - apps/desktop/src/main/testing-signed-launch.ts
    - e2e/support/device-review.ts
    - e2e/support/headless-profile.ts
    - e2e/support/headless-reporter.ts
  modified:
    - apps/desktop/e2e/smoke.e2e.ts
    - apps/desktop/e2e/support/folder-guest.mjs
    - apps/desktop/e2e/support/folder-install-fixture.sh
    - apps/desktop/e2e/support/folder-linux.ts
    - apps/desktop/e2e/support/local-folders.ts
    - apps/desktop/src/main/control-authority.test.ts
    - apps/desktop/src/main/daemon-launch.test.ts
    - apps/desktop/src/shared/runtime-state.test.ts
    - apps/desktop/src/shared/runtime-state.ts
    - apps/local-runtime/src/bundle.test.ts
    - apps/local-runtime/src/desktop-identity.ts
    - apps/local-runtime/src/testing-signed-device.ts
    - e2e/playwright.proof.config.ts
    - e2e/proof/headless-server.proof.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/support/work-zone-device.ts
    - scripts/headless-server-proof.sh
key-decisions:
  - "Do not start an old token-only desktop configuration. Offer migration to the owner."
  - "An unqualified service host returns an unavailable result before any enrollment. It cannot earn an installed qualification."
requirements-completed: []
actuals:
  tokens: 24956
  tasks: 2
  commits: 0
duration: 42 min
completed: 2026-12-15
status: complete
qualification:
  desktop-development: passed
  installed-linux-provider: unavailable
  native-production: pending
---

# Phase 08 Plan 25 · Supervised and installed runtime rehearsal

The supervised desktop kept the same public device and reopened both projects and the private local-folder channel after a real process restart. A fresh Debian service installed the matching issued bundle and correctly declined enrollment without a protected signer. Linux service qualification stays open.

## Scope

The frozen input was `4ad6d42349fab3eff6c5c3a2087e8b1e04bfdfe2f88f397eceb4fb07c57640fb`. The sorted 21-file source digest is `bfba4978fede08286dd99fe4bc47bb47a545164058c418db327c700c69eb2695`. Each path and its bytes have a terminating zero byte in the digest input. No task commit was made. This isolated copy has no branch or index and the combined verification gate remains with the coordinator.

1. The desktop now classifies token-only state as needing owner migration. Tests distinguish an unpaired launch, unavailable storage and interrupted handoff. The smoke test uses the compiled runtime and local-folder helper, checks the new process and connection and confirms that the previous one has ended. A synthetic Linux folder fixture has a dedicated test supervisor. It cannot qualify a production service account.
2. The installer rehearsal verifies the current service bundle, the npm call and SDK version, and checks that the obsolete credential file is absent. A private worker reviews the exact machine, account, code and checksum in memory. On an eligible host the remaining steps require a successful signed connection, refusal for a child, the same public device after restart, a shared session, browser operation, archive and revocation. The runner removes its temporary output and container and keeps only the aggregate outcome.

## Local verification

- The desktop regression failed twice before the classification change. Five unit files passed 129 checks. The installed-bundle selection initially failed two checks, then passed 22. The guest fixture rose from 7 of 8 to 8 of 8.
- `pnpm exec vitest run --project unit --maxWorkers 1 --retry=0 apps/desktop/src/main/daemon-launch.test.ts apps/local-runtime/src/bundle.test.ts` passed 94 checks twice in 9.0 and 8.6 seconds.
- `pnpm --filter @ocw/desktop test:smoke` required a compiled folder companion. The first added assertion failed on the source-only launch. Three consecutive compiled runs passed on macOS arm64 with Electron 44.4.5, a disposable test stack and mock Keychain. The last took 36.8 seconds including build and admission.
- Private launcher checks first failed three assertions. The service bundle selection also failed before the command included the four reviewed targets. `bash -n scripts/headless-server-proof.sh` and the unit group for `work-zone-device.test.ts`, `setup.test.ts` and `doctor.test.ts` passed. The 119 tests took 2.3 seconds. The private runner independently accepted the positive case and rejected six synthetic cases, including beforeAll, afterAll, a test failure, console output with failure, an attachment and a skip. No marker, retained error context or media survived.
- Desktop, local runtime and E2E type checks passed. Biome checked 19 sources with 29 informational suggestions and zero warnings or errors. The two shell files passed syntax checks. The overlapping groups had no skipped cases in the final runs.

## Deviations and open evidence

- [Rule 1] A source-only desktop launch could connect without its compiled folder companion. Stage the real compiled resources and check both channels before and after restart.
- [Rule 3] An isolated Compose network needed explicit non-overlapping ranges on the local engine. The first host-only bundle lacked the guest architecture. The successful installation used the reviewed service inputs and the API served its exact digest.
- `bash scripts/e2e-isolated.sh --cmd "bash scripts/headless-server-proof.sh"` reached the unprivileged Linux setup with the actual installer, an offline npm substitute and the non-systemd refusal. In 32.2 seconds it returned **78** for the fixed protected-provider refusal, with no pairing request. This is not a passing end-to-end service result. Both isolated data services stopped, the guest and temporary profile were removed and no production accounts were used.
- Repeat the owner approval, child isolation, restart, project sharing, browser, archive and revoke flow on a qualified service host. A physical protected store, installed desktop releases, separate execution accounts and real host sleep remain unobserved. The disposable development proofs cannot close those gates. Preserve the pre-commit combined verification requirement.

## Self-Check: PASSED

Verified all 21 sources against the recorded digest, the red and green totals, smoke results, the blocked service result and cleanup. The self-check covers this record only. There are no task commits.
