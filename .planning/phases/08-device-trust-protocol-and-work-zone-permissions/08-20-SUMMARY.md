---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "20"
subsystem: device
tags: [device, identity, rotation, recovery, desktop, local-runtime]
requires:
  - phase: "08-16"
    provides: Encrypted desktop enrollment and recovery
  - phase: "08-17"
    provides: Transactional device authority and connection fencing
  - phase: "08-18"
    provides: Protected service identity and installation state
provides:
  - Authenticated dual-signature key rotation across API replicas
  - Explicit owner replacement and interrupted key change recovery
  - Protected service and desktop candidate confirmation before retirement
affects: ["08-21", "08-22", "08-23", "08-24", "08-25", "08-26"]
tech-stack:
  added: []
  patterns:
    - Generation-scoped single-use challenge and conditional update under the tenant device lock
    - Recover the persisted candidate and confirm the new generation through signed exchange
key-files:
  created:
    - apps/api/src/modules/device/key-rotation.int.test.ts
    - apps/local-runtime/src/testing-key-rotation.ts
  modified:
    - apps/api/src/modules/device/device-grant.ts
    - apps/api/src/modules/device/device-identity.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/authz.int.test.ts
    - apps/local-runtime/src/device-key-store.ts
    - apps/local-runtime/src/cli.ts
    - apps/local-runtime/src/device-key-store.test.ts
    - apps/desktop/src/main/enroll.ts
    - apps/desktop/src/main/enroll.test.ts
    - apps/desktop/src/main/config-store.ts
    - apps/local-runtime/src/pair.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/pair.test.ts
    - apps/local-runtime/src/cli.test.ts
key-decisions:
  - Retain the original consumed approval as the stable recovery handle through dual-key changes.
  - Require a separate fresh owner decision for a lost key and the original explicit intent on retry.
  - Keep rotation in trusted main-process code and share signed exchange checks with the daemon.
requirements: ["DEV-02", "DEV-03"]
requirements-completed: []
status: complete
duration: 22 min
completed: 2026-12-15
actuals:
  tokens: 25716
  tasks: 2
  commits: 0
---

# Phase 8 Plan 20: Device key rotation and owner recovery summary

**The service and desktop can replace a live device key once under the same device identity, recover an interrupted reply and confirm the new generation before retiring the previous protected key.**

## Source and scope

The coordinator supplied an isolated offline snapshot with SHA-256 `2e9a3c471411b9c237580030a48b743604f968b1ea66a6d4a61b3dbbebd5328b`. The 14 existing inputs had digest `e92c761b4f762720cf77ad829e2e838f047c6d776c5390e3dc8dc431499ac65a`. Two test files were added.

| Source set | Files | SHA-256 |
| --- | ---: | --- |
| Plan paths | 10 | `d401d2ffdbfc5f8aa8d7a3419706911bd295972e8b0f516fd966885373049301` |
| Coordinator-approved additions | 6 | `c9611d9a2b5b79e8258decdc8856a5d3ee6784febb502a50a6cc46f4cff3155e` |
| Complete source selection | 16 | `9231b24421addfa5e71a4ff75b484e6edd1a9e14118924f798fb8c012140ae04` |

Each digest uses sorted relative file names. Each entry contains the name, NUL, file bytes and NUL. The summary is excluded. The actuals estimate is the ceiling of 102,863 unified diff characters divided by four. The coordinator owns the combined revision, shared planning records and commits.

## Task 1 — Commit one signed rotation across replicas

- Added device-authenticated `POST /api/v1/devices/rotate/challenge` and `POST /api/v1/devices/rotate`. A current, signed device requests a challenge for a candidate public key. Both keys sign the same server-bound intent. The proof covers the audience, API origin, client, tenant, owner, device, current and next generations, both fingerprints and expiry. The challenge lasts up to 60 seconds, capped at JWT expiry.
- The API consumes one generation-scoped Redis record and rechecks live HTTP authority, membership, `device.link`, grant and expiration under the tenant device lock. One conditional update advances the generation, drops the connection and records one attributable `device.key_rotated` event in the same transaction. The original registration, owner, consumed approval, grants and history remain in place.
- Same-key recovery checks the original approved fingerprint at its initial generation. Later generations require the same consumed approval and exact current key. A lost key uses the separate signed-in owner approval and fresh candidate proof. Replacement rechecks live device permission before writing.
- A post-commit notice retires only superseded links. The persisted generation fences earlier JWTs, negotiations, challenges and held acknowledgements even when delivery fails. Tests used two API instances and waited for a real PostgreSQL lock waiter before releasing the first transaction. Both orders of rotation, replacement and revoke were covered, as were competing rotations and competing approved replacements. The winner reconnected over a signed Device Link unless revoked.

## Task 2 — Resume a protected change

- `ocw-runtime enroll --rotate-key` reopens the configured service identity. It rejects mixed pairing actions, saves the candidate before proof and verifies signed exchange at the exact new generation before promotion and retirement. Interruption after promotion resumes retirement. The service reports the confirmed generation and asks the operator to restart the runtime.
- `DesktopEnrollment.rotate()` runs only in trusted main-process code. The encrypted pending state preserves the active key. A renderer reconnect can finish same-key recovery for a committed change. It cannot initiate a new rotation or choose a key or target. Promotion precedes the supervised restart.
- Lost-key replacement requires a genuine loss, saved device and origin, fresh explicit approval, matching owner, candidate and generations, then confirmation with the candidate. Retrying an ambiguous replacement requires `--replace-lost-key` and the saved candidate. A locked store requires unlock. Ordinary pairing cannot complete a pending replacement. User-managed material remains outside application retirement.
- The shared exchange routine checks pinned origin and the protected identity, validates the challenge, signs it and checks consistency of the returned token claims. The API verifies JWT signatures. No private material enters the renderer or the public device configuration.

## Verification

All checks used synthetic data and one Vitest worker. The serial PostgreSQL selection used disposable PostgreSQL and Redis behind the shared admission lock. Type checks also ran serially through the shared lock. Durations are Vitest execution times and exclude admission waits.

| Check | Observation | Duration |
| --- | --- | ---: |
| Initial API and route tests | 3 failed, 14 passed before adding the routes and authorization mapping | 19.79 s |
| Expanded API fixture | 13 failures exposed a test-helper scope error, corrected before implementation | 21.46 s |
| Corrected API red | 10 missing rotation cases failed, 3 existing owner controls passed | 22.91 s |
| API tracer | 28 of 28 passed in 2 files | 40.62 s |
| API tracer repeat with rollback, delayed notice and inactive-owner coverage | 31 of 31 passed in 2 files | 40.33 s |
| Expanded integration selection | 105 of 105 passed in 8 files | 144.88 s |
| Client red and green | 17 selected tests failed before implementation, then all 17 passed in 4 files. The name filter excluded 101 other cases in each run | 4.30 s and 6.97 s |
| Service subset during implementation | 13 selected tests passed, 93 excluded by name | 13.97 s |
| Initial direct client selection and integration repeat | 38 of 38 client tests and 16 of 16 rotation integration tests passed | 3.39 s and 33.26 s |
| Explicit replacement resume regression | 1 failed and 2 passed with 62 excluded by name, then 65 of 65 passed unfiltered in 3 files | 3.12 s and 3.85 s |
| V and existing approval dialog | 48 of 48 passed in 2 web files | 2.94 s |
| Final direct client selection | 40 of 40 passed in 2 files | 2.85 s |
| K | 40 of 40 passed in 2 files | 1.95 s |
| Expanded offline desktop and service selection | 1,158 of 1,158 passed in 55 files | 183.58 s |

The three expanded selections covered **1,311 tests across 65 files with zero failures and zero skips**. Focused repetitions and name-filtered iterations are excluded from this total. Disposable client profiles were isolated outside the real home directory and removed after each run. Package type checks passed for `@ocw/api`, `@ocw/local-runtime` and `@ocw/desktop`. Biome checked all 16 source files. Offline Semgrep 1.178.0 scanned the same 16 files with zero errors and findings.

### Reproduction commands

Run at the repository root inside the approved isolated runner. Use the shared PostgreSQL lock for integration commands and the type-check lock for each package. The offline service fixtures require a private disposable temporary directory outside the real home.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/key-rotation.int.test.ts apps/api/src/authz.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/device-key-store.test.ts apps/desktop/src/main/enroll.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/key-rotation.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/pair.test.ts apps/desktop/src/main/config-store.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/settings/devices-settings.test.tsx apps/web/components/settings/pair-approve-dialog.test.tsx
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/key-rotation.int.test.ts apps/api/src/authz.int.test.ts apps/api/src/modules/device/device-grant.int.test.ts apps/api/src/modules/device/device-identity.int.test.ts apps/api/src/modules/device/signed-exchange.int.test.ts apps/api/src/modules/device/socket-proof.int.test.ts apps/api/src/modules/device/revoke-races.int.test.ts apps/api/src/modules/device/handler-authority.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/service apps/local-runtime/src/device-key-store.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/device-signer.test.ts apps/local-runtime/src/config.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/doctor.test.ts apps/local-runtime/src/pair.test.ts apps/local-runtime/src/cli.test.ts
pnpm --filter @ocw/api typecheck
pnpm --filter @ocw/local-runtime typecheck
pnpm --filter @ocw/desktop typecheck
```

## Deviations from plan

- [Rule 2 - Critical functionality] The coordinator approved adding the desktop config store for encrypted candidate persistence and the runtime pairing module for explicit recovery. The daemon forwards its existing token URL, deadlines and rejection handling into the same exchange implementation used for candidate confirmation.
- [Rule 1 - Bug] A pending approved replacement could resume through ordinary service enrollment. A failing regression established this before the explicit intent check was added. Pairing and CLI tests cover the correction. A shared test-only synthetic peer drives both clients without a production export or a dependency change.
- The six additional paths are `apps/desktop/src/main/config-store.ts` and `apps/local-runtime/src/{pair,pair.test,daemon,testing-key-rotation,cli.test}.ts`. No public renderer method, new dependency or database migration was added.
- The coordinator requested a source digest instead of local commits in this offline snapshot. The shared planning state and phase-wide requirement status remain under coordinator ownership.

## Threat review

T-08-20-01 is covered by both signatures over the same one-use intent or a distinct fresh owner approval with candidate possession. T-08-20-02 is covered by live authorization under the device lock, a conditional generation check, transactional audit, rollback tests and both competing lock orders. The two authenticated rotation routes are within the planned trust boundary. The desktop continues to isolate signing in the main process.

## Remaining verification

The coordinator owns the wider identity and protocol sample, including drain, on the combined revision. These results are separate from the scoped totals above.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts apps/api/src/modules/device/drain.int.test.ts
```

The client tests exercise synthetic protected stores and offline peers. Native keychain, service-manager restart, packaged desktop and interactive owner journeys remain platform qualification work. Device Link reconnect was exercised separately with the actual local API and two replicas. No live provider, external CI, deployment or live migration ran here. Require `pnpm verify` on the exact combined tree before any commit or verification sign-off.

## Self-Check: PASSED

All 16 source paths exist in the isolated snapshot. A separate digest computation matched the recorded source SHA-256. The three full test reports total 1,311 passes in 65 files. The scoped diff contains no newly skipped tests, pending test markers or unresolved placeholders. There are no local commits to verify.
