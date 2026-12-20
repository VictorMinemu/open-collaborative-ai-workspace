---
phase: 09-desktop-shell-and-adapter-hardening
plan: "04"
subsystem: local-runtime
tags: [checkout, locking, native, packaging, distribution]
requires:
  - phase: "09-01"
    provides: In-process physical tree reservations and immutable admission snapshots
provides:
  - Profile-independent native checkout ownership and an explicit orphan refusal
  - Host-specific desktop packaging and validated input for four service targets
  - An additive checkoutHelpers manifest field verified by the API before caching
affects: ["09-09", "09-12", "09-38"]
actuals:
  tokens: 21073
  tasks: 3
  commits: 0
tech-stack:
  added: []
  patterns: [native file identity, ordered admission, checked executable metadata]
key-files:
  created:
    - apps/local-runtime/native/checkout/main.c
    - apps/local-runtime/scripts/build-checkout.mjs
    - apps/local-runtime/scripts/checkout-matrix.mjs
    - docs/adr/0080-physical-checkout-ownership.md
  modified:
    - apps/local-runtime/src/checkout.ts
    - apps/local-runtime/src/checkout.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/scripts/build-bundle.mjs
    - apps/desktop/scripts/build.mjs
    - apps/local-runtime/src/bundle.test.ts
    - packages/contracts/src/runtime-dist.ts
    - packages/contracts/src/runtime-dist.test.ts
    - apps/api/src/modules/device/distribution.ts
    - apps/api/src/modules/device/distribution.test.ts
key-decisions:
  - "Keep the physical checkout lease in a single per-user namespace across profiles."
  - "Refuse an unresolved armed claim until process-tree retirement can be proven."
  - "Bind the fourth bundle line to the exact source and targets while retaining the third-line folder payload."
requirements: ["RUNTIME-10"]
requirements-completed: []
coverage:
  - id: A1
    description: Separate profiles contest the same directory and preserve a single first mutation
    requirement: RUNTIME-10
    verification:
      - kind: unit
        ref: apps/local-runtime/src/checkout.test.ts
        status: pass
    human_judgment: false
  - id: A2
    description: Bundle and API agree on executable targets and verified bytes
    requirement: RUNTIME-10
    verification:
      - kind: unit
        ref: apps/local-runtime/src/bundle.test.ts
        status: pass
      - kind: unit
        ref: packages/contracts/src/runtime-dist.test.ts
        status: pass
      - kind: unit
        ref: apps/api/src/modules/device/distribution.test.ts
        status: pass
    human_judgment: false
status: complete
duration: 26min
completed: "2026-12-15"
---

# Phase 9 Plan 04: Physical checkout ownership

**Two independent daemons now serialize admission by physical directory identity. The API verifies every advertised native executable before serving its bundle.**

## Revision and scope

The non-Git integration snapshot includes the seven-file 09-01 predecessor
`b43d798c01f49c4875e1d5e42613ccc00dc62e9237a9585a1070a3a6214626d7`.
The fourteen source paths above hash to
`85429e758c76e645b3cf26dfaa30f05789825050f7a17a1721ba1099266526b2`
using sorted relative names, a NUL, exact file bytes and a NUL for each entry. This summary and coordinator-owned joins are excluded.
The build records a null source commit for this snapshot. No synthetic commit was supplied.
Execution began at 00:16:13 UTC on 2026-12-15 and ended at 00:41:50 UTC, still December 14 locally.

## Implementation

1. `checkout.ts` reserves the physical root, retains the Git base and requested subdirectory, and exchanges private messages with the native helper. `main.c` pins directory handles, checks ancestry, serializes admission and keeps the individual claim locked. The daemon arms it before effects, rechecks the project and holds ownership during adapter shutdown and in-flight transfer cleanup. Killed armed owners leave a conservative refusal.
2. `build-checkout.mjs` compiles one real host target. `checkout-matrix.mjs` requires separate review pins for a complete service build. `build-bundle.mjs` binds the selected metadata to the runtime and keeps the licensed checkout payload on line four. Desktop packaging builds a distinct native host package. ADR-0080 records the boundaries and takeover rule.
3. `runtime-dist.ts` constrains the optional extension in strict and tolerant readers. `distribution.ts` compares it with the record, source, target machine, byte count, SHA-256 and helper marker before caching. Tests recompute the outer bundle checksum after altering individual records. Legacy distributions keep their existing route and folder payload.

## Verification

All tests used synthetic fixtures. Run the following selections from the repository root with
`pnpm exec vitest run --project unit --maxWorkers 1` under the shared host reservation.
Times in this table are Vitest durations. Rows overlap and are not additive.

| Selection | Outcome |
| --- | --- |
| `apps/local-runtime/src/checkout.test.ts apps/local-runtime/src/daemon.test.ts` | Red 2 failed, 202 passed in 51.02 s. Both Git and ordinary nested registrations launched twice and wrote twice. Green 207 passed in 55.96 s. The feedback repeat passed 207 in 56.44 s. |
| `apps/local-runtime/src/bundle.test.ts apps/local-runtime/src/checkout.test.ts` | Red 5 failed, 29 passed in 10.68 s. Missing fourth line, absent review path and pre-existing directory removal were exposed. Green 34 passed in 12.94 s. |
| `packages/contracts/src/runtime-dist.test.ts apps/local-runtime/src/bundle.test.ts apps/api/src/modules/device/distribution.test.ts` | Red 4 failed, 50 passed and the API suite could not load in 9.00 s. The manifest lacked target metadata and the tolerant reader dropped malformed entries. With ordinary initialization the API alone had 2 failed and 6 passed in 8.39 s. It rejected a complete matrix and accepted an unadvertised record. The direct import rerun had 54 passes and the same import failure in 9.70 s. After the coordinator join, all 62 passed in 7.29 s. |
| `apps/local-runtime/src/bundle.test.ts apps/local-runtime/src/checkout.test.ts packages/contracts/src/runtime-dist.test.ts` | 69 passed in 12.19 s after sharing executable checks. |
| `apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts apps/local-runtime/src/checkout.test.ts` | 394 passed in 62.65 s, including the full tracer after final changes. |

The first filtered two-process red probe failed both selected tests in 3.31 s, with ten unrelated tests filtered out.
All full selections had zero skips. The native cases used distinct HOME and OCW_HOME values on macOS arm64,
case-insensitive APFS. Both Git and ordinary roots, symlink and case aliases, a renamed root, separate linked
worktrees, post-retirement reacquisition and an armed guard killed without descendants were observed.
A losing process performed zero writes and zero launches. The last check found zero surviving guard processes
or lease records. A private empty lock directory remained because the creating process could not be established.

## Packaging and static checks

- Under Node 24.22.1 and pnpm 12.8.1, `pnpm --filter @ocw/local-runtime run build:bundle --out <private-output>`
  produced a local runtime 0.6.1 bundle of 5,438,199 bytes with SHA-256
  `a68dd6d9c3b353291285b892804291797d92a4a205da989138bc15b21213e433`. The API loaded its actual payload.
- `OCW_RELEASE_BUILD=1 pnpm exec node apps/desktop/scripts/build.mjs --daemon --out <private-output>`
  used the cached production graph offline with scripts disabled and zero downloads. The real `afterPack` hook
  copied a separate 5,438,745-byte desktop bundle with SHA-256
  `67da06cc4fca5a24fd16f36006f4f20890db024c596104fc6a8f0d9c51a26d12` into a disposable layout.
  The API refused this desktop artifact. The copied daemon passed `version` and `browser-agent --check`
  under Node with disposable homes and updates disabled. The engine reported 1.64.1.
- Both outputs had the AGPL-3.0-only notice, separate original folder header and the same 52,128-byte
  macOS arm64 checkout helper, mode 0500, SHA-256
  `2ae3387a7ae41515479a02eddb15b9661b249393d1a4a9145e484aef1ee2dde7`.
  The executable passed strict local ad hoc signature verification. Its checked-in C source SHA-256 is
  `2f29b3cdfd25704f0886a2c8fd89cb1fffbaff7cccbca2c303b9b63a10b425d6`.
  The local build, desktop build and post-copy proof took 26 s, 124 s and 4 s including reservation waits.
- `pnpm exec biome check` on the twelve JS and TS paths passed, with two existing template-literal
  suggestions in the original folder schema. Offline Semgrep 1.178.0 with the repository rules scanned fourteen
  files with no findings or errors. The changed-line review found no disabled tests or unfinished implementations.
- The initial four-package typecheck stopped on two concurrent permission-template test signatures.
  `pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/local-runtime --workspace-concurrency=1 run typecheck`
  passed in 15 s. `pnpm --filter @ocw/api run typecheck` passed on the updated permission signatures in 97 s including the host reservation.

## Deviations and open gates

- Rule 1. A failed cleanup regression showed that retiring a pre-existing empty directory could remove state
  from another generation. The guard now records whether the namespace was created for participating leases.
  The orphan test verifies the exact record identity and bytes before removing only its own synthetic claim.
- Rule 3. An unrelated API initialization cycle blocked the direct hub test. The coordinator removed the
  routes dependency in `apps/api/src/modules/device/maintenance.ts` by reusing the existing resolved facts.
  The original direct import remains covered. That coordinator change is outside the fourteen-path hash.
- Windows NTFS, junctions, multiple volumes and native Linux storage were not qualified in this macOS run.
  Reviewed native inputs for all four service targets are still required for 09-38. Deterministic parser vectors
  were never promoted to a native result. Installer, updater and older-daemon preflight qualification remain open.
  The copied desktop staging proof did not launch a signed Electron release. Process-tree containment and proof
  before clearing an orphan remain 09-12 work.
- No central planning files, external CI, publication, live signing or Git operations were used for delivery.
  The coordinator owns combined verification. Require `pnpm verify` on the exact integrated tree before any commit.

## Self-Check: PASSED

The summary frontmatter parsed, all fourteen source paths were present and their recomputed digest matched.
The isolated snapshot has no task commits. Release and platform qualifications remain open as recorded above.
