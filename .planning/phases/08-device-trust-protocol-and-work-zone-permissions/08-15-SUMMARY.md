---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "15"
subsystem: device
tags: [ed25519, websocket, device-link, renewal, revocation]
requires:
  - phase: "08-13"
    provides: Verified signed device exchange and generation-bound JWT claims
  - phase: "08-14"
    provides: Protected signer reference and reviewed identity coordinates
provides:
  - One-use socket proof and transactional admission for bound devices
  - Early renewal with fresh challenges and ordered reconciliation
  - Permanent runtime shutdown on current rejection and stale connection checks
affects: ["08-16", "08-17", "08-18", "09-09"]
tech-stack:
  added: []
  patterns: [key possession, locked socket identity, bounded browser frames, cancellable exchange]
key-files:
  created:
    - apps/api/src/modules/device/socket-proof.int.test.ts
    - apps/local-runtime/src/testing-signed-device.ts
  modified:
    - packages/contracts/src/device-link.ts
    - apps/api/src/modules/device/link.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/testing-device.ts
    - apps/local-runtime/src/device-link.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.test.ts
    - apps/local-runtime/src/daemon.test.ts
    - packages/protocol/src/index.ts
    - apps/api/src/modules/device/auth.ts
    - apps/local-runtime/src/skills/session-skills.test.ts
    - packages/contracts/src/device-pairing.ts
    - apps/local-runtime/src/pair.ts
key-decisions:
  - "Only a matching proof and supported hello can claim a device row. The database decides whether a socket still owns it across replicas."
  - "Renew by reconnecting through the existing grace and resume protocol with a fresh exchange and socket proof."
  - "A current 4403 seals admission and replay synchronously before adapter cleanup. Superseded callbacks have no authority."
requirements: ["DEV-02", "DEV-01"]
requirements-completed: []
actuals:
  tokens: 32629
  tasks: 3
  commits: 0
duration: 33min
completed: "2026-12-15"
status: complete
---

# Phase 8 Plan 15: Device Link proof and renewal

**A bound runtime proves possession on each socket. It retains authorized work through renewal, and a current rejection stops execution, queued dispatch and replay.**

## Source and scope

The isolated local snapshot starts from the frozen 08-14 graph. The original 13 existing source files hashed to `ae799db9d4cc04eea80a2a86e80d5f51e014201f35409596a5b294675f67991f`. The final 15 files listed above hash to `b3d12d8a64977b52fd718db72e769b9f731bd510cf2ec0a489cf687365097082`. Both digests use SHA-256 over sorted relative names, each followed by NUL, file bytes and NUL. The summary is excluded. The unified diff contains 130,516 characters.

1. **Socket admission.** Contracts and protocol exports define strict proof and challenge frames. `auth.ts` checks the JWT, owner, permission and current enrollment before upgrade. `link.ts` rejects a browser origin, bounds handshake traffic and verifies a short-lived single-use challenge bound to the socket, connection ID, JWT digest, protocol version, purpose and full identity. A supported hello triggers a locked claim with a second deadline and identity check. The API sends no account data before authorization. The real two-replica fixture exercises proof substitution, rejection and timeout, delayed legacy hello after upgrade, missed notices and loss of the current holder.
2. **Runtime.** `daemon.ts` resolves the existing protected provider, validates both challenge contexts and checks the returned claims against the saved binding. `device-link.ts` renews early on a fresh connection and gates initialization and replay on the authenticated handshake. Each connection owns its callbacks. The current rejection path blocks new sends, commands, retries and queued events before asynchronous interruption and cleanup. A stale close cannot stop a replacement. Pending transfers keep the writer reserved until they settle and a new socket must receive redelivery before acknowledging them.
3. **Continued authority.** `hub.ts` checks the socket deadline, live identity, generation and current connection on admission, prepared command sends, command acknowledgements and initialization. Replacement notices target the prior holder. Offline cleanup clears only the current holder after grace. Browser snapshots use their own queue and a single authorization check per batch. They start in receive order without waiting for browser consumers or delaying the ordered JSON chain. The queue retains the newest 32 snapshots during a stall, at most 8 MiB of frame data. The skill harness validates both signatures and requires the issued short-lived JWT for bundle access. A substituted challenge fails before any bundle read.

## Verification

All runs used one worker and local synthetic identities. API integration used disposable PostgreSQL and Redis. The offline lockfile install reused cached packages with scripts disabled and no downloads. Filtered runs explicitly list the number outside the filter. Counts overlap.

| Check | Expected failure or correction | Passing result |
| --- | --- | --- |
| Real socket proof | 4 failed, 1 passed in 12.39 s. Import order initially exposed a cycle. | 5/5 in 25.23 s and 5/5 in 22.68 s before expansion, then 5/5 in 21.86 s after runtime integration |
| Signed daemon and client | 10 failed in 16.40 s. Two fixture timeouts in 8.58 s required waiting for resume before commands. | 10/10 in 2.89 s. Each focused run excluded 215. |
| Outstanding stopped writer | 1 failed, 224 passed in 68.33 s. Reproduced in 7.60 s with 224 excluded. | 10/10 in 5.42 s with 215 excluded. Both full files passed 225/225 in 62.72 s. |
| Stale generation, handover and abrupt loss | 4 failed, 8 passed in 25.63 s | 12/12 in 25.58 s |
| Signed skill bundle | 2 failed in 1.64 s with 12 excluded | 14/14 in 4.46 s |
| Shutdown during exchange | 1 failed in 1.90 s with 199 excluded | 10/10 in 3.33 s with 215 excluded |
| Delayed and active legacy sockets across upgrade | 2 failed in 11.80 s with 12 excluded | Socket proof, resume and ordered drain passed 32/32 in 59.85 s |
| Browser traffic | A 30-frame burst failed in 19.14 s with 14 excluded. Legacy revocation failed in 9.71 s with 15 excluded. | 23/23 in 35.82 s including the legacy browser suite, an actual row lock and stalled consumers |
| Controls K, P and C | Pairing, desktop configuration, contracts, Device Link and project paths | 130/130 across five files in 16.27 s |
| Expanded local runtime and controls | Includes signer, key storage, signed daemon and skill coverage | 371/371 across nine files in 68.57 s |
| API distribution and file acknowledgements | Direct import and compatibility checks | 12/12 in 2.55 s |
| Serial PostgreSQL and Redis integration | Socket proof, resume, drain, link authentication, pairing, Work Zone, authorization, session access, browser transport, account sources and signed exchange | 159/159 across 13 files in 155.97 s |

The final full runs had no skipped tests. TypeScript passed for contracts, protocol, local runtime and API in 52 s. Biome checked 15 files cleanly. Offline Semgrep 1.178.0 scanned all 15 with zero findings or errors. An in-memory bundle of the production CLI entry using the normal externals included both daemon and Device Link, with no synthetic signer fixture or tests in 562 inputs. The scan of added lines found no stubs, disabled tests or pending implementations.

## Deviations and handoff

- **Rule 3, import order.** Moved the protocol version constant into `packages/contracts/src/device-pairing.ts` and re-exported it through the existing interface. The regression imports link and proof schemas in both orders.
- **Rule 2, trusted provider.** Exposed the existing protected provider resolver in `apps/local-runtime/src/pair.ts`. An unresolved configured signer fails even if a legacy bearer remains. Both the daemon and skill test suites use `apps/local-runtime/src/testing-signed-device.ts` for synthetic signing and independent loopback verification.
- **Rule 1, race regressions.** Added cancellation on shutdown, checked delayed unbound admission and missed revocation, and serialized browser authorization independently from the ordered command stream. The tests retain legacy support, graceful drain, resume and writer exclusion.
- **Integration boundary.** This is the isolated 08-14-based candidate. The coordinator owns the checked merge with the concurrent 09-05 and 09-08 work, broader integration tests and the required `pnpm verify` on the exact combined tree before any commit. No Git operations, commits, central planning updates, service builds, external CI or live migrations were performed here.
- **Next plans.** 08-16 owns supervised desktop signing and the independent private folder launch secret. The existing folder pairing guard and original recovery material remain in force. Verify restart and migration of existing records before enabling that handoff. 08-17 owns wider transactional enforcement in downstream consumers and lifecycle changes. These local checks do not qualify a native credential backend or a packaged desktop client.

## Self-Check: PASSED

The GSD front matter parsed successfully. All 15 listed files exist and their recalculated digest matches the recorded candidate. The original 13 files match the frozen 08-14 inputs. The coordinator records the integrated revision separately.
