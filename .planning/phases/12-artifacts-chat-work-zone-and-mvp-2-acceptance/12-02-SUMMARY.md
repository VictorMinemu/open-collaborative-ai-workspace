---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "02"
status: complete
subsystem: api
tags: [artifacts, file-selection, device-link, protocol, work-zone]
requires:
  - phase: "11-09"
    provides: "Signed host lookup and exact live checkout validation"
provides:
  - "Authorization of one explicit publication selection for named readers"
  - "Negotiated artifact command and typed completion receipts"
affects: [12-07, 12-09, 12-13, 12-14, 12-16]
tech-stack:
  added: []
  patterns: [Live tenant authority, two-sided capability negotiation, typed acknowledgement]
key-files:
  created:
    - apps/api/src/modules/work-session/artifact-selection.int.test.ts
    - apps/api/src/modules/work-session/artifact-selection.ts
    - apps/api/src/testing-artifacts.ts
    - packages/contracts/src/session-artifacts.test.ts
    - packages/contracts/src/session-artifacts.ts
  modified:
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/index.ts
    - packages/db/src/schema/app.ts
    - packages/protocol/src/index.test.ts
    - packages/protocol/src/index.ts
key-decisions:
  - "Recheck the publisher, recipients and host lease after the file lookup."
  - "Keep publication capabilities independent of prompt attachments and ordinary Files operations."
requirements: [ART-01, ART-02]
requirements-completed: []
duration: 18min
completed: 2026-12-16
actuals:
  tokens: 11354
  tasks: 2
  commits: 0
---

# Phase 12 Plan 02 · Resolve one selected file and negotiate publication

**Publication requires a live selection, an authorized publisher and named recipients. Both Device Link peers must explicitly support the artifact command before the decoder accepts it.**

## Behavior and trust boundaries

- The strict input binds one operation ID, one checkout generation and handle, and 1–100 unique recipient IDs normalized before comparison. The signed-in publisher needs view, file view, file request, file sharing, prompt and upload rights. Every recipient needs active membership, view and file view. Preview and exact download remain independent decisions.
- Separate tenant transactions around host I/O compare owner, signing connection, generation, lease, repository, branch and admitted checkout. Exact lookup binds the relative path, identity and expiry. The observed commit can be absent. The admitted base cannot stand in for a new host observation. The resolver returns internal reservation facts only. The isolated tests observed no extra command or ordinary transfer. Dedicated artifact transfer persistence belongs to 12-09.
- The decoder requires protocol v1, resume, event receipts, checkout, Files and the independent `sessionArtifacts` offer on both sides of the authenticated connection. The command carries scoped identifiers, selection identity, generation, policy revision and expiry. A typed success receipt binds command and transfer IDs. A generic acknowledgement cannot publish. Only the server produces `artifact.created`. This change leaves advertisement and dispatch disabled.

## Test-first evidence and deviations

A preview-only reader passed Files metadata validation. Reusing that result for publication failed the initial assertion in 32.914s. Separate authorization preserved the positive preview case and passed 8/8 in 67.708s. The three-file group passed 17/17 in 145.218s and 264.566s before wire expansion.

Three of 44 wire cases failed in 2.459s on capability negotiation, command decoding and receipt preservation. The revised contracts and malformed and legacy vectors passed 49/49 in 2.254s. The extended command type then failed the API queue insert type check in 53.530s. A single type-list entry in `packages/db/src/schema/app.ts` advanced from 12-09. The underlying column remains text. This introduced no SQL or snapshot change. The first schema comparison failed because the formatter refused its input mode. Direct comparison passed in 1.621s and retained seven existing informational findings.

| Final selection | Passed | Wall seconds |
| --- | ---: | ---: |
| Selection, authority and host files | 17/17 | 171.400 |
| Protocol and selection contracts | 49/49 | 2.870 |
| Adjacent Device Link and prompt contracts | 132/132 | 3.216 |
| File contracts, runtime and storage | 58/58 | 11.317 |

No passing test group skipped cases. The sharing, policy and audience group passed 58/58 in 182.168s across the type-only schema edit. That result supplies context for the earlier nine-file input. Final API, database, contracts, protocol and runtime types passed in 62.203s, 3.210s, 4.147s, 2.548s and 4.746s. Biome checked all ten files in 0.615s.

The preparation started from an earlier projection with 11-01, 11-03, 11-04 and 11-09 inputs applied. Two protocol files already differed from the unmodified base. The diff below uses the retained versions before this plan.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-selection.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-selection.int.test.ts apps/api/src/modules/work-session/file-authority.int.test.ts apps/api/src/modules/work-session/host-files.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/protocol/src/index.test.ts packages/protocol/src/events.test.ts packages/contracts/src/session-artifacts.test.ts packages/contracts/src/work-session-files.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/device-link.test.ts packages/contracts/src/work-prompt-files.test.ts packages/contracts/src/work-session.test.ts packages/contracts/src/contracts.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session-files.test.ts apps/local-runtime/src/session-files.test.ts apps/api/src/modules/artifact/storage.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-download.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts packages/db/src/work-session-audience.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p packages/db/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p packages/protocol/tsconfig.json
pnpm exec tsc --noEmit -p apps/local-runtime/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/artifact-selection.int.test.ts apps/api/src/modules/work-session/artifact-selection.ts apps/api/src/testing-artifacts.ts packages/contracts/src/device-link.ts packages/contracts/src/index.ts packages/contracts/src/session-artifacts.test.ts packages/contracts/src/session-artifacts.ts packages/db/src/schema/app.ts packages/protocol/src/index.test.ts packages/protocol/src/index.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 10 paths above are compared with the five retained original files, which also match the 11-09 source graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 45,415 characters. The estimate rounds up after dividing by four and excludes this summary. Duration is the rounded span of the recorded checks from 18:30:12 to 18:48:38 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `853817a48d5e78e1ec4a8888368fbb702fb1525ece2bfe9f35f74817090ad90b`
- Source SHA-256 `4c3ebaef96d8e2e756b6d37cbe811693d802ab1fce772d985eee4fe9662f8c62`
- Per-file manifest SHA-256 `3de48d60e536beceda88de663221e099532dd82a85a6f9f2553aff7bbcffe667`
- Baseline graph SHA-256 `0b1fb80b56b377e40495d2a2a97b10d05ecbc12810d5d3e6131c7af387072988`
- Combined source graph SHA-256 `010b0e958b3ca8ff140ef43dc1819974dabd431e5e1a84d8a2b7c9e27a302f0d`
- Check index SHA-256 `cf73be5ba0c7f3618800aa8724c899b2e824e81a56b965c4a19a1a22b7a75206`
- Command index SHA-256 `7fce8dcc9f8c20fdaab97cf15192af9bdaf39a0f08d4bb44dc88923b65c5c9d3`
- Base graph before Phase 11 overlays SHA-256 `14c44fc00394c20510ee86559003fdf5edd6c00bc5614d8a2a429aca3103c677`

## Remaining checks

Check the host editor and nested 11-12 prompt reference form on integration. Preserve the command type exactly once alongside the 12-05 policy schema. Runtime descriptor checks, reservation, authenticated claims, actual publication and revocation remain separate. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 10 source hashes and the aggregate against the combined source graph. Matched five original files to the 11-09 graph and all ten delivered paths to the 12-07 input. Rehashed 29 indexed logs against their commands and outcomes.
