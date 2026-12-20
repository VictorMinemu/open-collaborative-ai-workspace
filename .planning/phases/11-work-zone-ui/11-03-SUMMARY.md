---
phase: 11-work-zone-ui
plan: "03"
status: complete
subsystem: work-zone
tags: [device-link, checkout, protocol, local-runtime, privacy]
requires:
  - phase: 11-01
    provides: "Per-viewer session access, cancellation and replay controls"
provides:
  - "Negotiated, ephemeral search and validation against the current leased checkout"
  - "A generation and expiring selection proof for each eligible live tree"
affects: [11-09, 11-12, 11-13]
tech-stack:
  added: []
  patterns: [Signed socket negotiation, lease-bound identity, bounded search]
key-files:
  created:
    - apps/local-runtime/src/session-inventory.test.ts
    - apps/local-runtime/src/session-inventory.ts
    - docs/adr/0091-work-zone-file-references.md
  modified:
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/session-events.ts
    - packages/protocol/src/index.ts
key-decisions:
  - "Offer sessionFiles independently of uploads and promptFileRefs."
  - "Rotate selection identity on a new lease and cancel outstanding work on disconnect."
requirements: [WZUI-06, WZUI-08, DESK-07]
requirements-completed: []
duration: 48min
completed: 2026-12-16
actuals:
  tokens: 17880
  tasks: 2
  commits: 0
---

# Phase 11 Plan 03 · Find and revalidate files in the active checkout

**A signed, confirmed Device Link can locate a clean file in the live worktree and validate the same selection until it changes or expires.**

## Behavior and trust boundaries

- Both peers must negotiate version 1 of checkout and `sessionFiles` on the current socket. A random UUID accompanies initial authenticated checkout evidence and confirmed resume. A surviving lease keeps its generation. A replacement rotates the generation and private key even for identical session and project IDs.
- Search uses the active working directory, shared path rules, ignore rules and regular-file checks. It excludes scratch and private folder snapshots, links, device aliases, runtime files and unsafe names. A five-minute selection proof binds the relative path, generation, identity and expiry. Validation preserves the original expiry.
- Each request has five seconds. Four concurrent searches may examine up to 32 directories, depth eight, 1,024 entries and 64 candidates per search. A reply contains at most 20 selections within 32 KiB. Truncation is explicit. Failures return no names. A retired socket cannot replay results.

## Test-first evidence

1. **Live search.** The first run failed 2/303 in 161.57s. Hello lacked the lookup offer and a supervised restart child returned 20. Both focused cases passed without relaxing the child deadline. Two complete runs passed 303/303 in 147.12s and 117.47s before expansion.
2. **Revalidation.** One of 74 failed in 18.34s when a reply survived a socket replacement. A focused case then found a missing nested selection, and one of nine wire cases accepted an unsafe name. Ephemeral filtering, exact selection checks and strict parsing corrected all three. A UUID set annotation fixed the test compiler error.

## Commands and results

The final preparation groups passed 305/305 in 118.54s, 81/81 in 18.12s and 48/48 callers in 8.28s. That covers 434 cases in 12 files. Graph 1103s independently repeated the first six files with 386/386 in 129.752s. The full runs had zero skips. Focused diagnostics filtered 266, 267, 269 or 268 unrelated cases and are excluded from the totals.

Biome checked eight TypeScript files in 0.183s. Contracts, protocol, local runtime and API typechecks passed in 4s, 2s, 52s and 109s including admission waits. The following commands reproduce the selections from the workspace root.

```bash
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts packages/protocol/src/index.test.ts packages/contracts/src/work-session-files.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-inventory.test.ts apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/checkout-binding.test.ts apps/local-runtime/src/scratch.test.ts packages/contracts/src/device-link.test.ts packages/contracts/src/device-link-skills.test.ts packages/contracts/src/scratch.test.ts packages/contracts/src/work-prompt-files.test.ts
for workspace in packages/contracts packages/protocol apps/local-runtime apps/api; do
  pnpm exec tsc --noEmit -p "$workspace/tsconfig.json"
done
pnpm exec biome check apps/local-runtime/src/{daemon.test,daemon,device-link,session-inventory.test,session-inventory}.ts packages/contracts/src/{device-link,session-events}.ts packages/protocol/src/index.ts
```

## Deviations and ownership

All nine planned paths match the preparation manifest. ADR-0091 remains proposed. The daemon offers lookup alone. Existing uploads retain `promptFiles`. Reference-bearing prompts require separate negotiation. This plan activates no client discovery, file transfers or editor launches.

## Source identity

Compared the 9 listed paths with 11-01. The source digest uses each sorted relative path, a zero byte, the file bytes and a zero byte. The summary is excluded. The token estimate uses the 71,518 characters in the unified diff divided by four and rounded up. This measures source size only. Duration is the rounded span of local receipts from 17:27:14 to 18:15:08 UTC, including waits.

- Existing inputs SHA-256 `20cc7064d27ff0e6de52b094d0e3a457253f98e75a61c47496ec1db3ae631017`
- Source SHA-256 `79135e25f2ba1efb0f92bf5cd476ee6406825ca757695f51c9ae24d278e1fe64`
- Per-file manifest SHA-256 `471cbd7e0c37524eda5ce21fcc62e694ddc63eec5635bb2ee61cc68ff364f617`
- Private index of 24 checks SHA-256 `e27da2c9c833ee79d540435ee58aae3b23625e496877b3369b66357bf64a87cd`
- Graph 1103s source SHA-256 `93ec3ca919e060c4f9d559e61022975ae5692df8a399bec52bf861e5874c5633`
- Numerical result SHA-256 `af773f049506e46498467c8c58707e88a222cc547284e05ef1354580215d0cf2`
- Numerical evidence SHA-256 `6a6028825a1e485c164d9b8aece4c491305ededfe3e1c9770043954e3f7f0d58`

## Remaining checks

The 11-09 relay must consume checkout evidence privately and recheck current authority. Prompt dispatch belongs to 11-12. Native Windows behavior and a full private-folder journey remain unverified. The coordinator retains the combined `pnpm verify` gate before any commit. Requirements remain open.

## Self-Check: PASSED

Verified all 9 source hashes, the aggregate and all 24 indexed receipts against their recorded origins.
