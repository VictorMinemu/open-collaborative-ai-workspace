---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "05"
subsystem: device
tags: [device-identity, postgresql, drizzle, tenant-isolation, ed25519, audit]
requires:
  - phase: "08-04"
    provides: Previously verified Device Link and replay controls
  - phase: "08-08"
    provides: Same-wave purpose-specific verifier receipts and shared proof encoding
provides:
  - Additive device and enrollment identity constraints with a verified migration parent
  - One transactional path for authorized creation, upgrade and lost-key replacement
  - Read-only committed reply recovery and a post-commit supersession callback
affects: ["08-09", "08-12", "08-13", "08-16", "08-17", "08-20"]
tech-stack:
  added: []
  patterns: [tenant row locks, conditional approval claim, after-commit dismissal, purpose-bound receipts]
key-files:
  created:
    - packages/db/drizzle/20261216080000_device_identity/migration.sql
    - packages/db/drizzle/20261216080000_device_identity/snapshot.json
    - packages/db/src/device-identity.int.test.ts
    - apps/api/src/modules/device/device-identity.ts
    - apps/api/src/modules/device/device-identity.int.test.ts
    - docs/adr/0078-device-identity.md
  modified:
    - packages/db/src/schema/app.ts
    - apps/api/src/upgrade.int.test.ts
    - apps/api/src/modules/device/enroll.ts
key-decisions:
  - "Keep all historical device references on the original row and retire its bearer hash on activation."
  - "Recheck the approved owner, intent, key and generation after locking, then consume and audit in the same transaction."
  - "A fresh recovery proof can read the current committed result. It cannot replace a key."
requirements-completed: []
coverage:
  - id: D1
    description: A legacy device and its references survive the migration under enforced tenant access
    requirement: DEV-02
    verification:
      - kind: integration
        ref: packages/db/src/device-identity.int.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/upgrade.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Only the approved current owner and key can bind once, and failed audit rolls back the claim
    requirement: DEV-02
    verification:
      - kind: integration
        ref: apps/api/src/modules/device/device-identity.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 706318
  tasks: 2
  commits: 0
duration: 17min
completed: "2026-12-14"
status: complete
---

# Phase 8 Plan 05: Device identity and owner-approved binding

**An approved key now binds to one durable device. Replacement preserves the device's history, and an interrupted response can be read again using the committed key, approval handle and a fresh proof.**

## Source and scope

The private local input was the reviewed wave 3 snapshot with SHA-256 `3773953789b265ab5ca09ad2a6051c88882d5f300700079de6edcbb60eefb4e2`. The nine paths above have SHA-256 `a839f853802e6d15f4e7b981cc2481c1299bceb85bbfc4b7e1c9710af5015d2b` over sorted relative names, each followed by NUL, file bytes and NUL. This excludes the summary and concurrent work. The 2,825,270-character unified diff includes the entire generated Drizzle snapshot. Its size dominates the chars/4 estimate.

The single merged parent was `20261216073900_chat_meetings_usage` (`15d6d3a0-90fe-40a1-aa6f-e9741e54eb73`). The reserved later slot was free. Pinned Drizzle Kit generated one migration from that parent with `pnpm --filter @ocw/db generate --name device_identity`. Its local clock prefix preceded the merged tip, so only the new directory was renamed to `20261216080000_device_identity`. The 99 snapshots now have one tip (`c14fee60-92d3-4bca-a56e-00c9f9f89873`). The earlier 98 migrations and snapshots retain SHA-256 `7f81a7fc23bb8e56e18c3cbf538640aaa0e34ab20c6425f1d2c9ad3f2d4067ab`. Both exact migration enumerations are in the existing upgrade test.

## Behavior

1. The migration isolates legacy requests, preserves unbound and revoked devices, and constrains public keys, their SHA-256 fingerprints, generations and identifiers. Signed requests must carry one complete intent. A composite foreign key binds a target to its organization and owner. The upgrade test retains a linked project, grant, session, prompt, pending command and legacy enrollment.
2. The signed branch of `enrollWithCodeHash` checks a verified receipt inside the approved tenant. It locks the approval and target, checks active membership and `device.pair`, verifies both deadlines and claims a single live request. Creation, upgrade and lost-key replacement each require exact approved state. The write clears legacy access and the previous connection, advances the generation, replaces the recovery handle, audits and publishes a device change. Only a committed change can invoke `onSuperseded`. Recovery is a separately verified read of the live binding. [ADR-0078](../../../docs/adr/0078-device-identity.md) records the transcript, storage requirements, qualification criteria and rollback boundary.

## Local verification

All checks used synthetic identities, ephemeral keys, local disposable PostgreSQL and Redis where needed, and a single test worker. Final selections had **zero skips**. Times are runner durations unless indicated. Repeated and overlapping selections are listed separately.

| Check | Result |
| --- | --- |
| Fresh schema and upgrade before implementation | 9 failed and 39 passed in 15.57 s. Missing schema and catalog entries were exposed. An active test grant also changed a pre-existing access assertion. |
| First upgrade after generation | 47 passed and 1 failed in 18.36 s. The exact tail catalog needed the same new slot. |
| Tracer and mandatory repeat | 48/48 in 17.39 s and 48/48 in 18.06 s across the database identity and upgrade suites. |
| Initial signed path before implementation | 2/2 failed in 11.39 s. The legacy implementation issued a bearer for signed input and allowed the wrong redemption route. The expanded suite then failed collection in 6.88 s before the binding module existed. |
| Binding and database identity | 14/14 in 16.11 s. Added coverage for a duplicate active key and a verified proof whose deadline passed before the claim. The final exact selection passed 16/16 in 16.89 s. |
| Final database selection | 130/130 across five files in 53.66 s. This included both identity suites, upgrade, legacy pairing and RLS isolation. A concurrent revocation won while binding waited on a row lock. A real rejected audit insert rolled back state and dismissal. |
| K and C, plus signing | Pairing, desktop config, project paths and both proof suites. An early run during concurrent signer changes had four failures in the two signer files and 56 passes in 1.80 s. The completed selection passed 60/60 in 2.48 s and 60/60 again in 1.75 s. |
| TypeScript | Both database and API passed serially twice, 69 s and 89 s elapsed including local admission. |
| Biome and offline Semgrep | All six TypeScript paths passed. Biome took 184 ms and reported seven pre-existing `useTemplate` suggestions in unrelated schema lines. Semgrep 1.178.0 reported zero findings and zero errors. |

## Deviations from Plan

- The first upgrade fixture gave a historical grant active access. Marking that synthetic grant revoked preserved the original reader assertion and retained a real reference to verify.
- The signed binding and recovery use the concurrently delivered 08-08 verifier directly. Test fixtures persist synthetic approved requests and use real Ed25519 signatures. No public route or dependency was added.
- This was a local non-Git execution. No staging, commits, shared planning updates, image builds, external CI, live migrations or native qualification were performed.

## Remaining gates

DEV-02 stays open. Owner-facing authorization, shared single-use challenges, generation-aware JWT and socket admission, live dismissal, rotation and signed-only retirement need the downstream plans. Legacy pairing and bearer lookup remain transitional for unbound devices. Native storage, restart, locked-store behavior, child isolation and revocation still require disposable platform qualification. The coordinator owns the joined checks and `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

All nine planned source paths exist, the prior migration digest is unchanged, the new snapshot has the expected single parent, and the ADR links resolve. No unimplemented behavior or skipped test remains in this plan's two tasks.
