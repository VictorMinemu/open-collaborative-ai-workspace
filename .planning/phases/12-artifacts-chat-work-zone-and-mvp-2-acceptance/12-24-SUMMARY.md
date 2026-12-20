---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "24"
status: complete
subsystem: api
tags: [work-zone, ai-chat, consent, dispatch, authorization]
requires:
  - phase: "12-17"
    provides: "Signed device settlement and replay safeguards"
  - phase: "12-23"
    provides: "Reviewed activation, host consent and preserved requester identity"
provides:
  - "One authorized delivery of the quoted AI summary"
  - "Protection against stale consent, queue substitution and audience expansion"
affects: [12-25, 12-28, 12-30]
tech-stack:
  added: []
  patterns: [sealed delivery, live audience checks, single-use dispatch]
key-files:
  created:
    - apps/api/src/modules/work-session/handoff-races.int.test.ts
    - apps/api/src/modules/work-session/launch-context.ts
  modified:
    - apps/api/src/modules/ai-chat/work-origin.ts
    - apps/api/src/modules/work-session/assign.ts
    - apps/api/src/modules/work-session/chat-handoff.int.test.ts
    - apps/api/src/modules/work-session/chat-launch.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/launch-audience.ts
    - apps/api/src/modules/work-session/participants.ts
    - apps/api/src/modules/work-session/queue-order.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/modules/work-session/visibility.ts
key-decisions:
  - "Bind the quotation and its authorization proof to the original approved prompt."
  - "Protect the first prompt and keep reviewed audience limits after dispatch."
requirements: [ART-04, ART-05]
requirements-completed: []
duration: 23min
completed: 2026-12-17
actuals:
  tokens: 16751
  tasks: 2
  commits: 0
---

# Phase 12 Plan 24 · Deliver reviewed AI context once under its original audience

**A reviewed AI handoff carries only the accepted quotation into the first authorized turn and prevents later edits, retries or audience changes from expanding that consent.**

## Activation and dispatch

1. The original creator rechecks the owner, selected source and revisions, readers, controls, connection and host admission. It uses the reserved first prompt, consumes the review and writes one origin notice. The task and quotation stay separate. A neutral queue label and title keep the quotation out of ordinary history. The first prompt is tainted, excluded from learning and retains the original attribution through the review. The session remains tainted. Checkout contention and Full access are refused.
2. The existing start command carries a short-lived encrypted delivery and a separately protected authorization snapshot. The requester transaction checks the consumed review and current source before opening the quotation. The signed socket transaction derives the requester from the persisted operation, session, first prompt and elected device command, then checks source and destination again. Only this system transaction may request the delivery variant. The device receives the authorized turn without the private command fields.

Claim or refusal clears the protected fields and leaves a replay marker. An uncertain send awaits its original receipt. Cancellation, terminal failure and host loss retire the prepared input. The queue prevents edits, reordering, steering or an alternate first prompt. Participant, visibility and assignment decisions preserve the reviewed owner and audience. The five extra paths cover AI source checks, assignment, queue order, launch audience and constructor wiring. The public request shape and device protocol stay unchanged.

## Test-first evidence and corrections

- Two initially selected cases failed in 16.49 s with 400 at summary validation. Replacing a synthetic identifier with a bounded sentence reached the missing activation branches. Both returned 404 in 18.01 s where host review required 202 and a pre-authorized launch required 200. Each focused attempt excluded six existing review cases. A name collision in the resolver then broke formatting, collection and type checking. Separating the caller from the reader restored both focused cases in 21.80 s.
- The eight-file first task input passed all 47 cases in 52.71 s and again in 51.41 s across four files without filtering. Its corrected API type check passed in 44.378 s.
- The first two race cases failed in 12.40 s because visibility, participant and ownership changes were allowed. Granting real queue permissions to the fixtures also exposed editing, ordering and substitution. Nine of eleven cases passed in 23.97 s before the additional guards. A second connection observed actual database and advisory locks during a paused send. Tests exercised competing claims, replay, source edits, lost grants, host revocation, cross-tenant access and an uncertain acknowledgement on reconnect.
- On all 13 paths the race group passed 52/52 in 75.60 s and the full activation group passed 47/47 in 56.54 s. Adjacent assignment, queue and launch checks passed 32/32 in 53.89 s. The transfer, launch and policy groups passed 18/18 in 30.17 s, 113/113 in 69.05 s and 65/65 in 31.62 s. No final group skipped cases. API types passed in 62.884 s and Biome checked all 13 files in 0.279 s.

Tests used isolated local services, synthetic accounts and device peers. The existing source-generation checks and Work Zone access rules continue to govern subsequent reads.

Implementation status covers the two local tasks and the checks recorded here. The combined source hashes establish file identity only.

## Reproduction commands

These commands reproduce the public test selections. Private scheduling and output settings are omitted. The integration groups use one worker on disposable local services. Some groups share tests, so their counts are reported separately.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/chat-handoff.int.test.ts apps/api/src/modules/work-session/chat-admission.int.test.ts apps/api/src/modules/work-session/dispatch-authority.int.test.ts apps/api/src/modules/ai-chat/work-origin.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/handoff-races.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/modules/work-session/participants.int.test.ts apps/api/src/modules/ai-chat/grants.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/assign.int.test.ts apps/api/src/modules/work-session/queue-order.int.test.ts apps/api/src/modules/work-session/chat-launch.int.test.ts apps/api/src/modules/work-session/admission-race.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/ai-chat/grants.int.test.ts apps/api/src/modules/transfers/delg-transfer-preview.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/modules/work-session/proposals.int.test.ts apps/api/src/modules/agent-channel/cards.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/files/delg-sharing-download.int.test.ts apps/api/src/modules/work-session/policy.int.test.ts packages/db/src/work-session-audience.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/launch-context.ts apps/api/src/modules/work-session/chat-launch.ts apps/api/src/modules/work-session/service.ts apps/api/src/modules/work-session/start.ts apps/api/src/modules/work-session/chat-handoff.int.test.ts apps/api/src/modules/work-session/participants.ts apps/api/src/modules/work-session/visibility.ts apps/api/src/modules/work-session/handoff-races.int.test.ts apps/api/src/modules/work-session/index.ts apps/api/src/modules/work-session/queue-order.ts apps/api/src/modules/work-session/launch-audience.ts apps/api/src/modules/ai-chat/work-origin.ts apps/api/src/modules/work-session/assign.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 13 paths above are compared with the eleven existing files in the joined publication and admission graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 67,002 characters. The estimate rounds up after dividing by four and excludes this summary. Each check index entry matches its command and the hash of its reduced log. Reported test durations use runner time. Type and lint times use elapsed command time. Duration rounds the recorded check intervals from 2026-12-17 14:38:21 to 15:00:56 UTC to the nearest minute, including waits within each interval. The first command index timestamp and final check index timestamp bound this interval. It excludes earlier preparation.

- Existing inputs SHA-256 `3e0d467f3ca7a1d5a4050e58787c0fb10c97a5e48fc40065da42400b5dde64ab`
- Source SHA-256 `f632200a6c7f0a83c0f6765474ed97efc67508de2b71f08e10ee6391f6a352e3`
- Per-file manifest SHA-256 `88f9ab05ba0107196a186e8c30f3708f5e655706b5ef7fdad5e37ee5d479a70d`
- Baseline graph SHA-256 `16f5d09ef841a7b1c485751cbfac615d75f7d052ffaece57bfb2db1041f64f5b`
- Combined source graph SHA-256 `7598749cf40a5fca13f5683e6b8b7d90f65946ca18af3a2d9ddc97d0fe4b11cf`
- First task manifest SHA-256 `8ad885acbc6d72d0dce16eccfc8951241e1eb3f13e8c38736509ed2dcf04a1a2`
- Recorded first task source SHA-256 `8e7e47e0739cb764f026c984f8e0d1a5bd85b564fcf6b986131b2383fa13ed97`
- Command index SHA-256 `b23c46b738cea9bb98125d0a24c37cf089b81f44878d90751e0113b9065a0b6c`
- Check index SHA-256 `ba012e525ba3074ad2c49352e92433656566e978d503e095f96636c650ef7948`

## Remaining checks

The production card reader connection belongs to 12-28. Installed client transport, browser and Compose journeys remain separate. Recheck dispatch and historical reader limits on the final combined source. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 13 source hashes and the aggregate against the combined source graph. Matched all 13 final source files to the input graph for 12-25 and verified all 22 command and log pairs. The eight-file first task digest comes from its recorded manifest and handoff. Three of those versions changed for the second task. No commit was made.
