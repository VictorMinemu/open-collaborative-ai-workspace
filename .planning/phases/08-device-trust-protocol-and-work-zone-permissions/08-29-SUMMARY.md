---
phase: 08-device-trust-protocol-and-work-zone-permissions
plan: "29"
subsystem: local-runtime
tags: [service, identity, recovery]
requires:
  - phase: 08-26
    provides: Signed device enrollment and recovery
provides:
  - Protected local provider with revision checks and separate management records
  - Recognition of an approved running release under a live controller lease
affects: ["08-30", "08-31", "08-32"]
key-files:
  created:
    - apps/local-runtime/src/service/linux-device-provider.ts
    - apps/local-runtime/src/service/linux-device-provider.test.ts
  modified:
    - apps/local-runtime/src/control-secret.ts
    - apps/local-runtime/src/device-key-store.ts
    - apps/local-runtime/src/maintenance/supervision.ts
    - apps/local-runtime/src/service/owner.ts
    - apps/local-runtime/src/service/owner.test.ts
requirements-completed: []
actuals:
  tasks: 2
  commits: 0
completed: "2026-12-17"
status: complete
---

# Phase 08 Plan 29 · Device custody and running release

The local software tests passed on the integrated candidate. The provider requires an independently authorized bootstrap, a live custodian and an installation lease for changes to control credentials. The ordinary CLI cannot obtain any authority from this module by opening the installation directory.

A fresh provider instance reopened the same pending candidate after a lost reply. The tests also cover conflicting revisions, interrupted promotion, denial after opening, wrong account and origin, changed policy, confirmed loss, separate control state, and malformed or mixed records. The owner check evaluates the approved release and live lease, including the case where an account-managed pointer identifies another build.

## Local evidence

Before implementation the new enrollment suite could not load its provider and the protected owner check was missing. Two subsequent negative tests caught continued access after authorization was withdrawn and a private detail in a lookup error. Both pass after correction.

The six suites below passed 96 of 96 in 5.84 seconds on the focused candidate. The integrated copy passed the same 96 in 4.58 seconds with no skips or retries. The local runtime typecheck and Biome passed on the seven affected files.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 --retry=0 \
  apps/local-runtime/src/service/linux-device-provider.test.ts \
  apps/local-runtime/src/device-key-store.test.ts apps/local-runtime/src/control-secret.test.ts \
  apps/local-runtime/src/pair.test.ts apps/local-runtime/src/service/owner.test.ts \
  apps/local-runtime/src/maintenance/supervision.test.ts
pnpm --filter @ocw/local-runtime run typecheck
```

- SHA-256 of the seven sorted checksum rows `e3403f8f4b6daf546269c803afcf860af219378c95651e9dacdfcdc9384a03ff`.
- Integrated manifest SHA-256 `eb33abe8b800679360cd461e29fb93993150fc99a4ddac90892860cfb3ee0adf` over 7,248 paths.

The tests supplied synthetic custody and leases. The [supervisor](08-30-PLAN.md), [manager integration](08-31-PLAN.md) and [independent Linux exercise](08-32-PLAN.md) remain separate. A module or unit file alone cannot qualify an installation under [ADR-0100](../../../docs/adr/0100-linux-service-device-provider.md). No service was activated.
