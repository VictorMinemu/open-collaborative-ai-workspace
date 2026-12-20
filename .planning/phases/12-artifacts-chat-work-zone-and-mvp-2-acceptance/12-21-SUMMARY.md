---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "21"
status: complete
subsystem: api
tags: [work-zone, chat, ai-chat, contracts, review]
requires:
  - phase: "12-12"
    provides: "Private launch reviews and source audience constraints"
provides:
  - "One authenticated preview for channels, threads and AI chats"
  - "Versioned consent references and separate quoted AI context"
affects: [12-22, 12-23, 12-24, 12-30]
tech-stack:
  added: []
  patterns: [versioned review, idempotent replacement, requester-only access]
key-files:
  created:
    - apps/api/src/modules/work-session/chat-handoff.int.test.ts
    - apps/api/src/modules/work-session/chat-launch.int.test.ts
    - apps/api/src/modules/work-session/chat-launch.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/work-session/launch-review.ts
    - apps/api/src/modules/work-session/routes.ts
    - packages/contracts/src/chat.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/work-launch.test.ts
    - packages/contracts/src/work-launch.ts
key-decisions:
  - "Keep preview and explicit confirmation separate."
  - "Replace a review only while its exact predecessor and source authority remain current."
requirements: [ART-04, ART-05]
requirements-completed: []
duration: 21min
completed: 2026-12-16
actuals:
  tokens: 11686
  tasks: 2
  commits: 0
---

# Phase 12 Plan 21 · Review a Work Zone launch from Chat

**An authenticated member can review a destination, its readers and an optional AI quotation before making a separate decision to launch.**

## Review behavior

1. `POST /api/v1/work-sessions/launch-review` binds a fresh origin proof to the operation. It validates the source, project, host, runtime, settings, task and reader selection. The route refuses query fields, limits the body to 256 KiB, rate-limits previews and returns a private, uncached response. Only the requester can read the preview, even if a later host decision is needed. Channel and thread previews contain no source text. The decision audit carries identifiers only.
2. For an AI origin, a bounded, editable quotation stays separate from the task. The server derives attribution, omitted participants, effective rights and taint. It rechecks the source for each reader. The private reservation, origin proof, encrypted inputs and internal source revision stay on the server. Reviewing neither starts a model turn nor transfers the quotation.

Replacing a review requires a fresh operation and the predecessor's full reference. The server locks the predecessor, checks owner, tenant, source continuity and current authority, then supersedes it and saves the replacement together. The earlier deadline limits the replacement. A failed edit preserves the valid predecessor and concurrent edits yield one winner. An exact retry can recover the current version. Losing and regaining a source entitlement invalidates the old review.

The additional five paths register the exact signed target in Device Link, export Chat types, add a typed desktop operation and cover both the strict request contract and the authenticated route inventory. The desktop transport still needs the installed signing branch.

## Test-first evidence and corrections

- The signed target test failed one of four in 0.490 s. The missing review route failed the channel case in 15.18 s. After registration the focused case passed in 13.99 s and a full group passed 40/40 in 42.08 s. A separate audit check then failed in 14.12 s with five cases filtered out. Recording the decision fixed the omission. The first task group passed 40/40 twice in 46.13 s and 42.38 s.
- The AI contract failed one of six in 0.916 s and all five initial AI route cases failed in 18.73 s. An intermediate run passed six tests but failed to initialize two suites in 0.837 s. A type-only import broke the module cycle. Contracts then passed 14/14 in 1.45 s and the initial AI group passed 31/31 in 45.62 s.
- On the eleven-file input, the complete channel group passed 40/40 in 54.18 s and the AI group passed 32/32 in 52.68 s. The contract group passed 14/14 in 1.31 s, authorization passed 16/16 in 18.82 s and origin checks passed 20/20 in 46.85 s. Adjacent launch and transfer groups passed 113/113 in 75.42 s and 18/18 in 31.79 s. No final group skipped tests.
- Contracts and API type checks passed in 3.980 s and 49.028 s. Biome checked all eleven files in 0.252 s. Local fixtures exercised competing edits, rollback, lost responses, reader access changes and inherited expiry.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

These commands reproduce the public test selections. Private scheduling and output settings are omitted. The integration groups use one worker on disposable local services. Some groups share tests, so their counts are reported separately.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/chat-launch.int.test.ts apps/api/src/modules/work-session/launch-review.int.test.ts apps/api/src/modules/work-session/start.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/chat-handoff.int.test.ts apps/api/src/modules/work-session/launch-audience.int.test.ts apps/api/src/modules/ai-chat/grants.int.test.ts apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-launch.test.ts packages/contracts/src/device-link.test.ts packages/contracts/src/desktop-operations.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/authz.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/prompt-origin.int.test.ts apps/api/src/modules/work-session/session-editor.int.test.ts apps/api/src/modules/work-session/prompt-identity.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/grants.int.test.ts apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/chat-launch.ts apps/api/src/modules/work-session/chat-launch.int.test.ts apps/api/src/modules/work-session/routes.ts packages/contracts/src/work-launch.ts apps/api/src/modules/work-session/launch-review.ts apps/api/src/modules/work-session/chat-handoff.int.test.ts packages/contracts/src/device-link.ts packages/contracts/src/work-launch.test.ts packages/contracts/src/chat.ts packages/contracts/src/desktop-operations.ts apps/api/src/authz.int.test.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 11 paths above are compared with the eight existing files before adding launch previews. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 46,742 characters. The estimate rounds up after dividing by four and excludes this summary. Each check index entry matches its command and the hash of its reduced log. Reported test durations use runner time. Type and lint times use elapsed command time. Duration rounds the recorded check intervals from 2026-12-16 20:43:01 to 21:03:41 UTC to the nearest minute, including waits within each interval. The implementation handoff supplies the two endpoints.

- Existing inputs SHA-256 `d54b868d4f6db6211e5b4594e027f405beb2e0ff167d3fc0fa12ce858ff62a81`
- Source SHA-256 `b17362743718a70cf66cdfb06afff739a8a53c3563f3efe66f4dae169658d0c4`
- Per-file manifest SHA-256 `291462fb7600d45912449e667f08b43dc26c80216244d425238d355c33e6ed2b`
- Baseline graph SHA-256 `7da1a1d86d60fdc0b367de0b541aca8cee1bbdf6c7a162f9acdff4959c240db5`
- Combined source graph SHA-256 `9f842dd85a71784541fc852b8e5d10568f089d5284adec9ee6e231e90f96f7c8`
- First task manifest SHA-256 `11c05ec3246a1b39f2a3b46fce05e46dae33e72b86b67af4063c74257f3ec0ea`
- Recorded first task source SHA-256 `fbc49f35d54ca0509a3657a22b5aa024e2b9a4c6795d1d592bef386d85fe90c2`
- Command index SHA-256 `b5531b396e8834238fb19b4ff5842a6886d96971cf220a8ab59c1d8547a17947`
- Check index SHA-256 `f3e1eb4c8da7c708dfab10d2da9e8d30fe0b845c9b6baeb18e6fa77629040bc9`

## Remaining checks

The review API does not create a session or approve a host. Keep later authenticated dispatch, the installed transport checks in 12-30 and client journeys separate. Recheck the review and authorization inventory with subsequent activation and AI dispatch edits. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 11 source hashes and the aggregate against the combined source graph. Verified the eleven source files against the input to 12-22 and all 29 command and log pairs. The ten-file first task digest is recorded in the original handoff. Four intermediate versions differ from the final files. No commit was made.
