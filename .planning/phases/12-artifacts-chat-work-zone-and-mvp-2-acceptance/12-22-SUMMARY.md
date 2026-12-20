---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "22"
status: complete
subsystem: api
tags: [work-zone, chat, ai-chat, cards, multiplayer]
requires:
  - phase: "12-21"
    provides: "Exact reviewed origin, operation and audience"
provides:
  - "Transactional platform notices with per-viewer card details"
  - "AI turn assembly that excludes system Work Zone notices"
affects: [12-23, 12-24, 12-25, 12-28]
tech-stack:
  added: []
  patterns: [transactional posting, per-viewer projection, strict system provenance]
key-files:
  created:
    - apps/api/src/modules/ai-chat/work-cards.int.test.ts
    - apps/api/src/modules/chat/work-cards.int.test.ts
    - apps/api/src/modules/chat/work-cards.ts
  modified:
    - apps/api/src/modules/ai-chat/service.ts
    - apps/api/src/modules/ai-chat/turn.ts
    - apps/api/src/modules/chat/index.ts
    - apps/api/src/modules/chat/message-actions.ts
    - packages/contracts/src/agent-cards.test.ts
    - packages/contracts/src/agent-cards.ts
key-decisions:
  - "Make Chat the only writer of launch and result notices."
  - "Remove live platform Work Zone notices before deriving model history and participants."
requirements: [ART-04, ART-05, ART-06]
requirements-completed: []
duration: 24min
completed: 2026-12-17
actuals:
  tokens: 14795
  tasks: 2
  commits: 0
---

# Phase 12 Plan 22 · Post one Chat notice and keep it out of AI turns

**Chat can post a single platform-owned notice in the original conversation while preserving ordinary authorship, thread accounting and the next multiplayer model turn.**

## Posting and projection

1. Chat locks the exact thread root before the shared source checks. The launch or result binding connects the approved operation to the session, origin and initiator. A result also binds the artifact and version. AI results require the active launch message and generation. Posting, thread accounting, event and identifier-only audit share the caller's transaction. A retry with current authority returns the existing receipt without incrementing the root or publishing again. Changed destinations, stale versions and retired origins fail.
2. Only authorized history reads can supply card details for the viewer. The shared stream carries the message identifier. A missing reader, expected denial, retirement or substituted version leaves a neutral message. Unexpected errors propagate. Deleting the notice or thread root retires the origin and linked AI results while preserving the session. Ordinary user and agent posts, edits and card actions cannot forge this binding.

## Test-first evidence and corrections

- The contract failed one of 13 cases in 0.632 s. A missing Chat writer failed the first posting case in 18.17 s. One of five expanded cases failed in 13.96 s. Moving the tenant lookup before the stream lock while retaining the locked posting check fixed cross-tenant handling. The five-file first task group passed 13/13 twice in 20.49 s and 23.99 s. Contract checks passed 14/14 twice in 0.388 s and 0.374 s.
- The first AI and history selections each failed both cases in 13.11 s and 13.63 s. Four of eleven deletion and provenance checks failed in 25.28 s. A later group still failed one of eleven in 20.68 s. A separate denial case exposed one failure in ten in 13.17 s. The neutral response for expected denials restored 10/10 in 12.20 s.
- On the original eight paths, the Chat group passed 17/17 in 19.64 s, contracts passed 14/14 in 0.290 s and the adjacent launch and transfer groups passed 113/113 in 43.23 s and 18/18 in 20.05 s. The multiplayer group still failed one of 67 in 43.73 s. The model received a neutral Work Zone notice. The initial static check of a proposed fix used an incomplete invocation. A corrected static check passed in 0.178 s without applying it.

## Ninth file and corrected result

The coordinator applied the additional change to `apps/api/src/modules/ai-chat/turn.ts`. The new filter uses `isWorkCardNotice` before deriving participants and model turns. It matches a live system row with the fixed notice and no author ID. It preserves genuine user or agent text and ordinary access notices.

The corrected nine-file graph passed the same four-file integration selection 67/67 in 72.106 s with zero pending tests. It covered three AI card, ten Chat card, 17 multiplayer and 37 agent card cases. Contracts and API type checks completed successfully in 4 s and 49 s. The separate Biome result reports nine files checked in 66 ms with no edits. The earlier eight-file failure remains part of the record.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

The first Biome command represents the original eight files. The last includes the coordinator's additional file. Repeat the multiplayer group on the corrected version. These public commands omit private scheduling and output settings. The selections overlap.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/chat/work-cards.int.test.ts apps/api/src/modules/chat/threads.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/agent-cards.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/work-cards.int.test.ts apps/api/src/modules/chat/work-cards.int.test.ts apps/api/src/modules/ai-chat/multiplayer.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/grants.int.test.ts apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/chat/work-cards.ts apps/api/src/modules/chat/index.ts apps/api/src/modules/chat/work-cards.int.test.ts packages/contracts/src/agent-cards.ts packages/contracts/src/agent-cards.test.ts apps/api/src/modules/ai-chat/service.ts apps/api/src/modules/ai-chat/work-cards.int.test.ts apps/api/src/modules/chat/message-actions.ts
pnpm exec biome check apps/api/src/modules/chat/work-cards.ts apps/api/src/modules/chat/index.ts apps/api/src/modules/chat/work-cards.int.test.ts packages/contracts/src/agent-cards.ts packages/contracts/src/agent-cards.test.ts apps/api/src/modules/ai-chat/service.ts apps/api/src/modules/ai-chat/work-cards.int.test.ts apps/api/src/modules/chat/message-actions.ts apps/api/src/modules/ai-chat/turn.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 9 paths above are compared with the five existing files in the original scope plus the prior AI turn implementation. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 59,177 characters. The estimate rounds up after dividing by four and excludes this summary. Each check index entry matches its command and the hash of its reduced log. Reported test durations use runner time. Type and lint times use elapsed command time. Duration rounds the recorded check intervals from 2026-12-16 21:04:01 to 21:26:25 and 2026-12-17 13:55:11 to 13:56:50 UTC to the nearest minute, including waits within each interval. The first interval covers the original eight-file effort. The second covers the recorded correction checks. The overnight gap is excluded.

- Existing inputs SHA-256 `68339d66c15d57ead13295fc7b01962d1ef5db5281c5b725b00ecd8ccdece5c6`
- Source SHA-256 `cf71ee6ce11fc0dc9810db4685f1539b331363c6791332f6db05b4e32c5fcbd9`
- Per-file manifest SHA-256 `dad710d5a78fc9e1c6469278c897aad5aa7b2f83e4c34804fef24840a294762b`
- Baseline graph SHA-256 `9f842dd85a71784541fc852b8e5d10568f089d5284adec9ee6e231e90f96f7c8`
- Combined source graph SHA-256 `41dc77986887e4e21db3304063a5622fd61e86aa4030954ac961b39b3420704b`
- First task manifest SHA-256 `a117b3a8a12b6ce68908ee2d6102d0e8d3a432f8141ae9efb97a3fb35b0e2a94`
- Recorded first task source SHA-256 `7d12a4b2778a2ce9ec1398506284128789846760dc53840bc1debe4c37320d5f`
- Command index SHA-256 `c5550958abeb033c5bd2b44a81928c14f2d0a0abcac587501de97c06d493f9c6`
- Check index SHA-256 `828d4d12826a2f8a2850f7b59f00c4f2f70ddf9d4e30ae22351d425997921b2e`
- Eight-file source SHA-256 `6a2763783e0d0ca1627b44744fd780b4a3f6e0b9320a60562ec65d4c6db60f46`
- Additional AI turn source SHA-256 `49886bf8c0fded5b27334c81b663a8eee054cdb8960683539360eb545ea9bcfd`
- Corrected integration report SHA-256 `77f772b931dd679d91796ffae7088b629994f9b2d3ea9e1dee04814b5a30e86c`
- Type check log SHA-256 `ddf828e989d2d98a42043864ef7ea22aefd383b3f9344b40399188e139dd649b`
- Lint log SHA-256 `0999ce737472214421de3f5bb10d932986c1f639b20c272092468c14f37cb11b`

## Remaining checks

The production reader connection for the 12-25 card details belongs to 12-28. These checks cover the posting and projection interfaces and local model fixture. They leave live application wiring and client rendering for the later combined checks. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 9 source hashes and the aggregate against the combined source graph. Verified the five-file first task manifest, all 39 original records, the eight-file aggregate and the original and corrected turn hashes. The nine-file manifest matches the corrected integration and type graph. Lint has a separate successful exit and file count. No commit was made.
