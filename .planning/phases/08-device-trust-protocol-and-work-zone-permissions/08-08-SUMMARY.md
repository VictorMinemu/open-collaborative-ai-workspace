---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "08"
subsystem: device
tags: [ed25519, proof-of-possession, device-link, enrollment]
requires:
  - phase: "08-04"
    provides: Shared Device Link protocol and versioned recovery behavior
provides:
  - Canonical device proof schemas and a browser-compatible byte encoder
  - A protected key store interface and deployment-bound daemon signer
  - Stateless API checks for seven distinct purposes and dual-key rotation
affects: ["08-05", "08-09", "08-12", "08-13", "08-14", "08-15", "08-16", "08-20"]
actuals:
  tokens: 11093
  tasks: 2
  commits: 0
tech-stack:
  added: []
  patterns: [Ed25519 detached signatures, strict discriminated schemas, immutable verified receipts]
key-files:
  created:
    - apps/api/src/modules/device/device-proof.ts
    - apps/api/src/modules/device/device-proof.test.ts
    - apps/local-runtime/src/device-signer.ts
    - apps/local-runtime/src/device-signer.test.ts
    - packages/contracts/src/device-proof-vectors.test-fixture.ts
  modified:
    - packages/contracts/src/device-pairing.ts
    - packages/protocol/src/index.ts
key-decisions:
  - "Sign a domain-separated sequence of UTF-8 fields framed with unsigned big-endian 16-bit lengths."
  - "Reopen the protected slot and match its fingerprint before publishing a signer bound to a configured origin and client."
  - "Issue separate private-brand receipts for enrollment and reply recovery. Keep authorization, atomic consumption and lifecycle state in the owning endpoints."
requirements: ["DEV-02"]
requirements-completed: []
coverage:
  - id: D1
    description: A persisted Ed25519 candidate proves the approved device identity across both endpoints
    requirement: DEV-02
    verification:
      - kind: unit
        ref: apps/api/src/modules/device/device-proof.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: The daemon rejects storage failure, mismatched contexts and role substitution
    requirement: DEV-02
    verification:
      - kind: unit
        ref: apps/local-runtime/src/device-signer.test.ts
        status: pass
    human_judgment: false
duration: 11min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 08: Device proof of possession

**An enrolled device can prove control of its protected Ed25519 key for one specific purpose. A replacement requires the candidate key, and an ordinary rotation requires both keys over the same intent.**

## Source and scope

The coordinator supplied the integrated 08-01 through 08-04 baseline `3773953789b265ab5ca09ad2a6051c88882d5f300700079de6edcbb60eefb4e2`. The seven listed paths have combined SHA-256 `fe71699e5e6ef55e0796b6764c5778f6c21be349b91c799abc3c72bc577e19a5`. The input is the sorted relative path, NUL, file bytes and NUL for each file. The unified diff against that baseline contains 44,370 characters. Dividing by four and rounding up gives 11,093 estimated tokens.

Both tasks ran in an isolated non-Git snapshot from 2026-12-14 23:55 through 2026-12-15 00:06 UTC. There are no task commits. The coordinator owns source import, combined checks, planning records and commits.

## Accomplishments

- The two endpoints import one protocol codec. The verifier reconstructs the signed fields from trusted server data and checks the pinned key and fingerprint. Only the signature, version and algorithm travel in the detached proof.
- The signer reopens a saved candidate before use. It exposes only public identity and methods for enrollment, read-only recovery, token exchange, socket admission and rotation. The API distinguishes new enrollment, unbound upgrade and approved lost-key replacement. The socket check independently hashes the presented JWT.
- Tests check the [RFC 8032 examples](https://www.rfc-editor.org/rfc/rfc8032.html#section-7.1), independent byte and signature digests, all 42 directed cross-purpose pairs, field changes, wrong generations, deadlines, unsupported versions, malformed encodings, low-order points and storage failures. Verified receipts omit sensitive fields from ordinary serialization. Test identities are synthetic or published vectors.

## Verification

All Vitest runs used `pnpm exec vitest run --project unit --maxWorkers 1` with the listed selections. Times are Vitest execution durations.

| Selection | Result | Duration |
| --- | --- | --- |
| API enrollment before implementation | The initial import failed, then 2 of 2 assertions failed on the absent codec and signer | 0.868 s and 0.786 s |
| API enrollment after implementation and tracer repeat | 2 of 2 passed twice | 1.19 s and 1.22 s |
| Both proof suites before expansion | 28 failed, 7 passed | 1.45 s |
| Both proof suites after expansion | 35 of 35 passed | 1.12 s |
| Receipt serialization and JWT type regressions before hardening | 4 failed, 31 passed | 1.05 s |
| Final API and daemon proof suites | 35 of 35 passed | 1.10 s |
| Final proof suites with `packages/contracts/src/device-pairing.test.ts` | 58 of 58 passed | 1.47 s |
| K and P controls plus protocol compatibility | 118 of 118 passed | 15.59 s |

The two non-overlapping final selections cover **176 tests in eight files with zero skips**. The controls were `apps/local-runtime/src/pair.test.ts`, `apps/desktop/src/main/config-store.test.ts`, `packages/contracts/src/contracts.test.ts`, `apps/local-runtime/src/device-link.test.ts` and `packages/protocol/src/index.test.ts`.

Biome checked all seven paths with no outstanding fixes. The contracts, protocol and Local Runtime workspace type checks passed. A final strict TypeScript check covering both new suites and their source dependencies passed. The concurrent full API check reported five diagnostics in the in-progress 08-05 `device-identity.int.test.ts` involving the identity module, enrollment mode, recovery ID and generation. The full API rerun belongs to the combined checks.

## Deviations from Plan

- [Rule 2] The coordinator authorized the shared test-only fixture file so the daemon and API can use one vector corpus without exposing it through production exports.
- [Rule 1] Four added regression assertions caught binary JWT inputs and ordinary serialization of validated challenge data. Both endpoints now require a JWT string. The API uses private fields and distinct receipt brands without a registry or replay history.

## Remaining verification

DEV-02 remains open. The endpoint plans own the grant, permission recheck, final expiry, atomic one-use claim and durable identity transaction. This slice does not change production routes, socket admission or legacy authentication. Protected storage was exercised with injected stores. Native service and desktop qualification, restart, revocation, cross-replica races and real transport journeys remain separate checks. The coordinator owns the joined PostgreSQL and Redis selection and must run `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

All seven paths and this summary exist. The source digest and recorded test counts match the local verification results. No commits were created in this snapshot.
