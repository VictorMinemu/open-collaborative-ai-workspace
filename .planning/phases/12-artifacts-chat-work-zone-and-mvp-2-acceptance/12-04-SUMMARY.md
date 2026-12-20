---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "04"
subsystem: testing
tags: [artifacts, playwright, tls, web, desktop, compose]
status: complete
requires: []
provides:
  - Private artifact test selectors, receipt validation and a restricted Playwright reporter
  - Loopback storage TLS and a checked Compose inventory
affects: ["12-08", "12-10", "12-31", "12-32", "12-33", "12-34", "12-35"]
tech-stack:
  added: []
  patterns: [per-run TLS, private output, serial Playwright projects]
key-files:
  created:
    - e2e/support/artifact-proof.ts
    - e2e/support/artifact-proof.test.ts
    - scripts/gate/artifact-tls.mjs
  modified:
    - e2e/playwright.config.ts
    - apps/desktop/e2e/playwright.config.ts
    - e2e/playwright.compose.config.ts
    - scripts/gate/compose-gate.mjs
    - scripts/gate/compose-gate.test.mjs
    - scripts/e2e-isolated.sh
key-decisions:
  - Use the existing B test for the two additional assertions before teardown.
  - Keep ephemeral loopback trust local to the proof processes.
  - Consume the original Playwright summary format only after checking the complete private inventory.
requirements-addressed: ["ART-06"]
requirements-completed: []
duration: 26min
completed: 2026-12-16
actuals:
  tokens: 37554
  tasks: 2
  commits: 0
---

# Phase 12 Plan 04: Private artifact acceptance harness

The local runner now checks proof ownership, test selection and storage TLS before issuing a short-lived receipt. A real Playwright subprocess recorded the first failing assertion and duration while withholding the thrown value, headers, URLs, attachments and console output.

## Candidate and scope

The private candidate is `graph-1018q`. The nine source paths in the frontmatter have combined SHA-256 `7ab04e82696d873dfda17265ac821b42132bfe3b5e0c2ceedd46fb0bd19df9ad`. This digest covers each sorted relative path, a NUL byte, the file bytes and another NUL byte. The separate manifest and 39 run records stay in private evidence. The estimate uses the 150,214 characters of these realized source files divided by four, rounded up. The projection has no Git metadata to measure a revision diff.

Both harness tasks are complete on this projection. The coordinator owns the accepted Phase 11 base, combined verification, Git history, planning state and ART-06 acceptance. There were no commits, production changes, edits to Scenario B or changes to persistent Garage data.

## Test-first evidence

1. The first tracer failed in 1.413 s at the default web selector assertion, originally line 17. The ordinary project admitted a private file. The next regression exposed the missing proof module. A real assertion failure also showed that Playwright writes final run metadata after the reporter's end hook. The exit hook removes that output. The tracer and prior fixtures then passed twice before task 2, each with 9/9 tests and zero skips, in 6.149 s and 4.770 s.
2. The first Compose regression had 30 passes and one failure in 2.524 s because the guarded report consumer was absent. Further red cases covered ordinary discovery of A, a missing TLS helper and gate entry checks. A TLS test distinguished rejection during certificate verification from rejection of an incorrect HTTP Host. The new width and stale-issuer tests exposed acceptance of one web width and a receipt without a live issuer. Earlier messaging and no-argument preflight tests caught two compatibility regressions. Both now pass.

## Final local checks

Each duration measures one whole invocation. Repeated suites overlap. All final suites had zero failures and zero skipped cases.

| Command | Result | Seconds |
| --- | --- | ---: |
| `node --test scripts/gate/compose-gate.test.mjs scripts/gate/lib.test.mjs` | 37/37 | 4.443 |
| `pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-proof.test.ts` | 10/10 | 6.824 |
| `pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-proof.test.ts e2e/support/chmu-fixtures.test.ts` | 11/11 | 7.588 |
| `node --test --test-concurrency=1 scripts/e2e-env-parity.test.mjs scripts/chmu-operator.test.mjs scripts/e2e-profiles.test.mjs scripts/messaging-isolation.test.mjs scripts/gate/proxy-check.test.mjs` | 52/52 | 4.966 |
| `pnpm exec tsc --noEmit -p e2e/tsconfig.json` | passed | 5.543 |
| `pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json` | passed | 3.534 |
| `pnpm exec biome check` on all eight TypeScript and JavaScript paths above | passed | 0.355 |
| `bash -n scripts/e2e-isolated.sh` | passed | 0.033 |

The type checks ran serially through the shared slot. The synthetic tests used the real Playwright CLI without launching a browser. They exercised a failed assertion, failed setup, output collision, retry, inert screenshot helper, invalid receipts and a ten-result Compose report. A real HTTPS exchange with a loopback test service verified trust, Host and raw path preservation, rejected wrong trust and an occupied port, and checked cleanup.

## Cross-plan contract

- Use `OCW_ART_PROOF=1` and a new or empty owner-only `PRIVATE_RUN_DIR` outside the checkout. The isolated runner owns the machine lock. Only the launcher issues `OCW_ART_PROFILE`, `OCW_ART_RUN`, `OCW_ART_REVISION`, `OCW_ART_BUILD`, `OCW_ART_PIN` and per-process `NODE_EXTRA_CA_CERTS`. Call `assertArtifactProof("web")`, `assertArtifactProof("desktop")` or `assertArtifactProof("compose")` before loading a private fixture or creating actors. Direct invocation with the flag alone fails.
- Web uses a private setup-generated `OCW_E2E_ENV_FILE` outside the checkout, project `ocw-art-<suffix>` with 6–32 lowercase letters, digits or hyphens, and a fresh port block from 41 through 650. The runner derives its separate storage project, service ports and synthetic setup identity. Keep the 12-31 and 12-32 commands with both width selectors, one worker, zero retries, tracing off and output under `web`. The new test files are `work-zone-artifacts.spec.ts` and `chat-work-zone.spec.ts`. Shared web files remain available for policy, visibility, Work Zone, cards and multiplayer. The phone-specific visibility test remains mobile-only in this profile.
- The 12-08 Electron launcher can use `claimArtifactRun` and `withArtifactProof("desktop", env, build, ca, run)` around `apps/desktop/e2e/artifact-workspace.e2e.ts`. Use the verified Caddy origin, an isolated profile and the actual combined build digest. The reporter uses the fixed case and project ID `electron`. The launcher still owns pairing, renderer and daemon checks and cleanup.
- Ordinary Compose retains setup, the desktop attachment case, agent consultation, automations and the original B1–B4 test with its teardown. It excludes `e2e/compose/scenario-a.spec.ts`. Protected Compose requires `setup/setup`, `desktop/attachments` and one each of `A`, `B`, `consult` and `automations` on both `desktop` and `mobile`. In the guarded branch of the same B test, append `{ type: "artifact-case", description: "B5" }` and then `{ type: "artifact-case", description: "return" }` to `testInfo.annotations` after their respective successful assertions, before existing teardown. Missing, duplicate or reordered markers fail the consumer.
- The reporter writes only closed case identifiers, numeric assertion location and timing, attempt and step counts, status and run/build identity. The private files are `<profile>-first.json` on failure and `<profile>-report.json`. Check the runner exit and the separate `web-cleanup.json` or `compose-cleanup.json` for actual teardown. A successful report alone cannot establish acceptance.

## Qualifications and deviations

- The synthetic inventories exercise real configuration selectors and the protected reporter. Browser, bundled Electron, real Compose and live Garage runs remain for the coordinator. The later specifications and full discovery check in 12-35 must demonstrate the actual A, extended B and AI return flows. No browser, Docker operation, package installation, external provider, signing, publication or CI run was used here.
- Web binds both S3 origins to the verified local HTTPS listener. Compose uses the verified Caddy signing origin and its existing internal Garage endpoint for ciphertext only. The listener refuses customer encryption key headers over the internal HTTP hop. This design assumes application envelope encryption. A protection mode requiring keys at Garage needs an encrypted internal hop before acceptance.
- The web launcher and API receive the per-run trust. The existing `e2e/support/work-zone-device.ts` environment filter removes `NODE_EXTRA_CA_CERTS`. Where a later runtime must contact this signer directly, its fixture owner needs to pass only the verified per-run CA. This harness leaves that separate profile untouched.
- The coordinator still needs to check the final source, project labels, free space, engine, browser build, ports and matching web build on the accepted tree. Run `pnpm verify` on the exact combined tree before any commit. This isolated GSD execution intentionally leaves commit and global state updates to that coordinator.

## Self-Check: PASSED

All nine planned source paths and the summary exist. The individual source hashes, combined digest and 39 private log hashes matched the recorded evidence. No Git metadata is present in this projection.
