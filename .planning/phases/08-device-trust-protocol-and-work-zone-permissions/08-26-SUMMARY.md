---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "26"
subsystem: device-link
tags: [work-zone, signed-device, operator-recovery, browser, desktop]
requires:
  - phase: "08-10"
    provides: Work Zone authorization templates and per-viewer decisions
  - phase: "08-25"
    provides: Measured desktop restart and separate installed-service qualification record
provides:
  - Owner and administrator revocation on separate signed runtime processes
  - Current operator procedures for activation, replacement and recovery
  - A measured browser regression on a single production web build
affects: [09-37, 10-02, 10-04, 11-01]
tech-stack:
  added: []
  patterns: [fresh enrollment, explicit owner decisions, protected numeric reporting]
key-files:
  created: []
  modified:
    - .env.example
    - apps/web/components/work-zone/approval-banner.tsx
    - apps/web/components/work-zone/browser/work-signin-card.test.tsx
    - apps/web/components/work-zone/browser/work-signin-card.tsx
    - docs/DEMO.md
    - docs/INSTALL.md
    - docs/SERVER.md
    - e2e/playwright.config.ts
    - e2e/support/keys-test.ts
    - e2e/support/pairing.ts
    - e2e/support/screenshots.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/support/work-zone-device.ts
    - e2e/tests/device-trust.spec.ts
    - e2e/tests/headless-pairing.spec.ts
    - e2e/tests/work-zone-browser.spec.ts
    - e2e/tests/work-zone-controls.spec.ts
    - e2e/tests/work-zone-headless-server.spec.ts
    - e2e/tests/work-zone-shared-devices.spec.ts
    - e2e/tests/work-zone-steer.spec.ts
    - e2e/tests/work-zone.spec.ts
    - scripts/ocw/setup.mjs
    - scripts/ocw/setup.test.mjs
key-decisions:
  - "Use the signed pairing route for disposable devices. Keep the existing request limits and separate the two pairing projects."
  - "An explicit one-time approval and a later save are separate decisions. Losing the pending request cancels the approval action."
  - "Keep the installed service and exact-source verification results separate from browser acceptance."
requirements-completed: []
actuals:
  tokens: 18954
  tasks: 2
  commits: 0
duration: 64 min
completed: 2026-12-15
status: complete
qualification:
  signed-browser: passed
  installed-linux-provider: unavailable
  platform-qualification: pending
  integrated-gates: pending
---

# Phase 08 Plan 26 · Live device revocation and recovery

An owner and an authorized administrator each removed a different running device. The UI dropped its live state and the signed process exited. A stale response could not restore the removed device. Setup and upgrade instructions now describe the same owner-confirmed path.

## Source

The input manifest was `2a1fe7afd6ef8833ebc57813f0d77546e5d06a308e407f22853bb8e7dd4aee91`. The 23 sorted source paths above hash to `05c5239ec309f46a3a609e36cdc67a3b7d6a6ebe32d409e54e6e2936785f8926` with the repository-relative path and bytes each terminated by a zero byte. The frozen integration record identifies the combined candidate. One production web build, `jOE3iD8Do3ktjLVrGUFOY`, served all six accepted groups below. The change estimate uses unified diff characters divided by four.

## Task 1 · Revocation

- Replaced the last legacy device in the Work Zone journey. Start and stop the actual local child, account for its exit and use its signed device identity throughout. Keep fixture Git and process state isolated.
- A distinct owner and administrator see runtime versions and permitted running work, review the choice and confirm revocation. The checks include a denied administrator, a teammate, a second tenant, a held list response, a second delete and exactly one terminal failure for the affected work. The separate two-listener integration tests exercise the peer API and publication loss.
- Four initial fixture assertions failed. All 17 passed after wiring the process lifecycle. Four output-selection assertions failed before the protected selection and suite hooks. All 30 then passed. The final unit selection passed 418 tests in nine files in 17.7 s. The final web selection passed 174 in seven files in 6.1 s. Both TypeScript checks passed.

## Task 2 · Operator path and local acceptance

- The earlier cutover had already removed the legacy switch. Two setup regressions caught obsolete operator guidance. All ten setup tests passed in 1.34 s, including generated configuration. The guides cover reader-first upgrades, activation, same-device migration, lost replies, two-key rotation, lost-key replacement, unavailable storage, revocation and signed-capable rollback. Existing credential cleanup belongs to the operator.
- With one integration worker, cutover, public routes, paired replica races and permission templates passed 64/64 in four files in 41.4 s. Drain, identity, protocol and affected transport checks passed 114/114 across nine files in 172.6 s. No case was skipped in either selection.
- A previous iteration of the signed matrix also passed 10 cases and setup. The repeat on the final web build replaces that earlier result. The measured groups below used fresh local fixtures. Every group had one setup and no skipped case. The output check allowed only the runner's final status in its normal results folder.

| Journey | Application cases | Assertions including setup | Seconds |
| --- | ---: | ---: | ---: |
| Browser handoff | 2 | 300 | 55.94 |
| Headless service | 12 | 231 | 91.34 |
| Pairing on mobile | 5 | 238 | 38.28 |
| Pairing on desktop | 5 | 225 | 40.54 |
| Session controls | 6 | 383 | 85.98 |
| Live revocation, shared devices, checkout and steering | 10 | 732 | 158.46 |
| **Total** | **40** | **2109** | **470.54** |

## Deviations from Plan

- [Rule 1] The browser handoff opened the requested view without resolving its pending one-time decision. Three component cases failed before the correction and all fifteen passed afterward. Only an explicit matching action can approve the pending request. The separate save still requires a person. Both browser projects observe the actual response and save boundary.
- [Rule 1] The mobile composer check read the server while the steer was still waiting. Both the waiting and received states render the same bubble. The final check waits for the visible receipt and the author's name before asserting the committed turn, the absence of a queued notice and the final completed state. The failure came from a fresh signed run with nine other application cases passing.
- [Rule 2] Apply the private reporter and hook coverage to the signed journeys, including named selections. Persist aggregate outcomes only.
- [Rule 3] The fresh fixture uses the actual issued pairing interaction, releases the first writer before starting the next and selects the intended project action by its accessible header. A combined enrollment batch exhausted the existing per-address allowance. Fresh pairing projects keep the same caps and all original outcomes. Failed attempts remain separate.
- No commit was made. The repository requires the full combined verification before any commit, and the current integration branch is outside the executor's commit namespace.

## Open qualification

The supervised development restart from [08-25](08-25-SUMMARY.md) passed three times. The installed Linux host lacked a qualified protected store and returned 78 before pairing. A synthetic headless process cannot qualify that provider. The operator and packaged-platform checks remain open. See [the validation record](08-VALIDATION.md) for subsequent full local and Compose results. Neither those gates nor a deployment are claimed by this record. No live migration, real account or external CI was used.

## Self-Check: PASSED

Verified the 23-path digest, required red and green results, browser case identities, project coverage, web build, output inventory and local project shutdown. The combined gates and platform checks remain separately tracked. There are no task commits.
