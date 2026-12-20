---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "13"
subsystem: device
tags: [ed25519, jwt, redis, postgresql, authorization]
requires:
  - phase: "08-06"
    provides: Device principal decisions through the permission resolver
  - phase: "08-08"
    provides: Canonical exchange challenges and detached proofs
  - phase: "08-09"
    provides: Approved key binding, recovery context and independent API replicas
provides:
  - Short-lived device credentials bound to the currently registered key and generation
  - A one-use proof exchange on shared state across replicas
  - Real enrollment fixtures for the token, mobile and transfer boundaries
affects: ["08-14", "08-15", "08-17", "08-18", "08-19", "08-20", "08-22", "08-27"]
tech-stack:
  added: []
  patterns: [strict token variants, explicit transport, atomic claim, tenant row locks]
key-files:
  created:
    - apps/api/src/modules/device/signed-exchange.int.test.ts
    - apps/api/src/testing-device-grant.ts
  modified:
    - packages/contracts/src/permissions.ts
    - apps/api/src/modules/identity/jwt.ts
    - apps/api/src/modules/identity/service.ts
    - apps/api/src/modules/device/auth.ts
    - apps/api/src/modules/identity/jwt.int.test.ts
    - apps/api/src/modules/identity/mobile.int.test.ts
    - apps/api/src/modules/work-session/file-transfer.int.test.ts
    - apps/api/src/modules/device/token.ts
    - apps/api/src/modules/device/device-proof.ts
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/work-browser/signin-routes.ts
    - apps/api/src/modules/device/device-grant.ts
key-decisions:
  - "Keep the transitional signer isolated behind a repeated generation-zero lookup in a tenant transaction."
  - "Return a fresh nonce over caller-known context without a tenant lookup. Require a matching key, client and generation under lock after proof verification."
  - "Use a typed transport at authentication. Signed sockets stay closed until a connection-specific proof can be verified."
requirements: ["DEV-02"]
requirements-completed: []
coverage:
  - id: D1
    description: Valid device claims, current tenant and key checks, class separation and HTTP transfer admission
    requirement: DEV-02
    verification:
      - kind: integration
        ref: apps/api/src/modules/identity/jwt.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/identity/mobile.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-session/file-transfer.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Public challenge boundaries, one credential per proof and concurrent revocation
    requirement: DEV-02
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/signed-exchange.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/authz.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 16380
  tasks: 3
  commits: 0
duration: 36min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 13: Generation-bound credentials and a one-use exchange

**An approved machine can prove possession of its current key once to obtain a ten-minute device credential. The issuer and the HTTP guard check the same tenant, active owner and live key generation.**

## Source and execution

The coordinator's private non-Git snapshot started with plans 08-01 through 08-04 at SHA-256 `3773953789b265ab5ca09ad2a6051c88882d5f300700079de6edcbb60eefb4e2`. Frozen inputs included 08-06 at `e62b4291ec738b0920a56f82d3782c6ea3255864bcdbfa42dff1c68cb6da38fc` and 08-09 at `1a30139360ee9401522f8b9c514eb6aa30bdbed2302b8f945d1a4627ba474999`. The fifteen paths listed above have SHA-256 `3c30a71c5f3190ad5054bf7c3fb975a93d7de1a6da0f86b5d89a254d50e0ed98` over each sorted relative name, NUL, file bytes and NUL. The unified diff spans 65,520 characters. Execution ran from 00:44 to 01:19 UTC on 2026-12-15. The coordinator owns shared planning metadata, joined verification and commits.

## Behavior and interfaces

- Bound EdDSA credentials have the configured issuer, exact `ocw:device-link` audience, `typ=device`, 600-second lifetime, a key ID equal to the approved key's SHA-256 fingerprint and a positive generation. A partially bound payload cannot pass the strict transitional schema. Only a bodyless exchange on a current unbound row with a matching token hash can use the generation-zero signer.
- The client posts the saved organization, owner, public client, device, generation and fingerprint to `POST /api/v1/devices/challenge` using `organizationId`, `ownerUserId`, `clientId`, `deviceId`, `generation` and `fingerprint`. A fresh `DeviceExchangeChallenge` adds the configured origin, exchange purpose, audience, version, algorithm, nonce, challenge ID and exclusive expiry. Issuance performs no tenant lookup. Each route accepts at most 2 KiB and applies a 60-per-minute limit per IPv4 address or IPv6 /64. Signed requests require HTTPS outside isolated loopback.
- The client checks the context and submits `challengeId`, `publicKey` and the detached `proof` to `POST /api/v1/devices/token`, without an Authorization header. Redis reserves the challenge for 60 seconds under a hashed identifier. A single atomic claim precedes proof verification. Each Redis operation has a one-second deadline. A failed call needs a new challenge. Invalid proofs, unavailable state, stale credentials and replay return the same generic refusal. Answers use `no-store` and `no-cache`.
- The server validates possession before tenant access. Under shared row locks it requires the identical registered key, live generation, active owner, approved client and a fresh `device.link` decision. It rechecks expiry after waits and before returning. The transaction writes a device-attributed issuance event with generation only in metadata. Membership loss blocks proof. User sign-out removes browser authority while service devices retain an independent lifecycle.
- A signed bearer authorizes HTTP at admission. A separate typed socket branch refuses signed bearer-only connections. The current compatibility path stays available to unbound devices. The tests use real enrollment, a session on the upgraded machine and a successful byte transfer. They isolate one wrong organization while preserving the exact device, key and generation.

## Verification

The focused runs used one worker, synthetic identities, disposable PostgreSQL and Redis, and disposable object storage for transfers. Times below are the test runner's durations and exclude the local admission queue.

| Selection | Outcome | Duration |
| --- | --- | --- |
| Task 1 credential tracer before implementation | 4 expected failures, 9 passed | 13.89 s |
| Task 1 first implementation | 1 failure in the resolver-denial fixture, 12 passed | 14.46 s |
| Task 1 corrected tracer | 13 passed | 13.63 s |
| Mandatory tracer repeat | 13 passed | 12.73 s |
| Task 2 mobile, JWT and transfer before signer switch | 4 expected failures, 39 passed | 108.19 s |
| Task 2 after the signer switch with Task 3 before exchange implementation | 43 passed for Task 2. Task 3 had 14 expected failures and 10 passes across exchange and route inventories | 118.87 s |
| Task 3 exchange, route inventory and existing enrollment | 42 passed. The original bodyless exchange failed | 33.32 s |
| Task 3 repeat after handling the absent body separately | 43 passed | 34.06 s |
| Unit controls K, C and P, contract and proof tests | 188 passed in 8 files, repeated successfully | 17.32 s and 16.58 s |

The six direct integration files cover 86 distinct tests. Together with the unit selection they cover 274 tests. All 274 passed in their respective focused selections with no skips. The Task 2 result predates the Task 3 route change, so a combined-tree run remains with the coordinator. Combined admission and runner startup overhead was approximately 1,262 s across the integration invocations above. API and contracts typechecks passed. Biome checked all 15 files. Offline Semgrep 1.178.0 checked the same files with zero findings or errors.

The concurrency test queued an actual revocation, two fresh proofs and two credentialed HTTP requests on separate API instances. It waited for PostgreSQL to report all five waiting transactions, released the initial fixture lock, required four refusals and verified that only the earlier issuance was audited. The fixture releases the gate and settles outstanding calls during cleanup.

## Deviations from Plan

- [Rule 2] The coordinator approved four additional source paths. A test-only fixture uses ephemeral keys and the real enrollment ceremony. The socket and browser callers supply a required transport. The existing grant module exports its transport check and imports bearer parsing from device authentication to keep the module graph acyclic.
- [Rule 1] A rule intended for people and agents did not deny a device. The corrected tracer checks the resolver call and its negative decision directly. It separately changes actual owner membership and device state in PostgreSQL.
- [Rule 1] The installed Fastify validator supplies `null` when the wire body is absent. An optional schema denied the legacy exchange. The handler now validates every supplied body with strict Zod while preserving genuine absence. The suite sends explicit JSON null, malformed proof and mixed credentials to ensure they cannot take the unbound branch. An isolated six-case Fastify check reproduced the distinction. The first compatibility regression also blocked three concurrent Work Session fixture setups before this correction. The 09-02 executor confirmed a repeat of the exact turn-mode, steer and settings files passed all 68 cases in 50.88 s with no skips. That separate result is outside the focused totals above.
- Local admission was serialized. The task 2 repeat and task 3 failing assertions shared one invocation. The coordinator owns the wider identity, pairing, drain, work-session and transport sample.

## Remaining verification

DEV-02 remains open. In 08-15 replace the signed socket refusal only with connection-specific proof. In 08-17 enforce current authority and expiry inside each protected transaction. In 08-19 migrate transitional fixtures and in 08-20 preserve the approved client reference across rotation. The compatibility route remains until coordinated retirement. These checks did not exercise native key storage, fleet rollout, external HTTPS, a daemon or desktop session, browser end-to-end behavior, live migrations or external CI. The coordinator must run `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

All fifteen listed files and this summary exist. Recomputed the source digest and checked focused counts against the local runner results. No skipped or placeholder cases remain in these files. No Git or shared planning-state mutation was performed in the private snapshot.
