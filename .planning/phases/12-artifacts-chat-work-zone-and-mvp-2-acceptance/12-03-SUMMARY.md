---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "03"
status: complete
subsystem: api
tags: [work-zone, chat, ai-chat, grants, postgres]
requires:
  - phase: 06-04
    provides: Direct, unit and organization AI chat grants with live revocation
  - phase: "07.38"
    provides: Source review and plain-text disclosure rules
  - phase: "07.39"
    provides: Viewer-scoped quotes and isolation of private processing
provides:
  - Strict channel, thread and AI chat source identities
  - Per-viewer read and post decisions and a separate owner handoff
  - A versioned roster and editable, attributed AI chat summary
affects: [12-06, 12-19, 12-20, 12-21, 12-22, 12-24, 12-29]
tech-stack:
  added: []
  patterns: [tenant-bound actors, resolver decisions, ordered source revisions]
key-files:
  created:
    - apps/api/src/modules/chat/work-origin.ts
    - apps/api/src/modules/chat/work-origin.int.test.ts
    - apps/api/src/modules/ai-chat/work-origin.ts
    - apps/api/src/modules/ai-chat/work-origin.int.test.ts
    - apps/api/src/testing-work-launch.ts
    - packages/contracts/src/work-launch.ts
  modified:
    - apps/api/src/modules/chat/index.ts
    - apps/api/src/modules/ai-chat/index.ts
    - packages/contracts/src/chat.ts
key-decisions:
  - Read and post require fresh source decisions for the current tenant actor.
  - Handoff also requires the owner to hold live AI chat use and sharing rights.
  - The projection includes at most eight short lines and binds the complete eligible snapshot.
requirements: [ART-04, ART-05]
requirements-completed: []
coverage:
  - id: D1
    description: Channel access and exact active thread or message placement
    requirement: ART-04
    verification:
      - kind: integration
        ref: apps/api/src/modules/chat/work-origin.int.test.ts
        status: pass
    human_judgment: false
  - id: D2
    description: Current AI chat authority, revision changes and privacy exclusions
    requirement: ART-05
    verification:
      - kind: integration
        ref: apps/api/src/modules/ai-chat/work-origin.int.test.ts
        status: pass
    human_judgment: false
actuals:
  tokens: 10961
  tasks: 2
  commits: 0
duration: 19m 20s
completed: 2026-12-16
---

# Phase 12 Plan 03: Chat sources for a Work Zone

**The Chat and AI Chat modules now resolve the current viewer’s rights against the exact origin. Only an authorized AI chat owner can prepare the handoff digest.**

This is a local candidate on `graph-1019` for integration after Phase 11. Both source tasks are implemented. ART-04 and ART-05 remain open.

## Behavior

- `resolveWorkOrigin(core, tx, source, intent)` derives the actor from the tenant transaction. Text channels and single-level threads require a live source and the Work Zone module. Public reading can survive loss of posting rights. A result in a thread must match its root. The bare 404 covers wrong kinds, boards, archived or foreign channels and deleted, missing or substituted roots. Reading returns identity and revision. Posting also checks membership and the resolver’s post decision.
- `resolveAiWorkOrigin` uses the same inputs and adds the owner-only handoff intent. The live chat grant expression and resolver decide which people can read or write. Matching names remain separate. The revision includes applicable grants, membership generations, effective source rights and ordered eligible turns. A participation row gives no authority.
- The handoff considers up to 100 candidate turns. It takes the opening sentence of each of the last eight eligible turns, up to 240 Unicode code points per line. It checks the complete body before extraction and checks the assembled digest again. Attribution is separate. The proposal can be empty if no safe text survives. The shared `WorkLaunchSummary` contract requires a nonempty review for later use.
- The projection excludes quote-bearing rows, references, attachments, imported transfers, skill invocations, notices, deleted rows, incomplete answers, unsafe text and model outputs marked as using the web or truncated. The model’s latest generation must have completed and its original question must qualify. The query never reads personal memory, model instructions, private processing or tool output. No session, card, approval, model call or usage entry is created by review.

## Test-first evidence

Before implementation, seven access, transfer and privacy suites passed 28 cases. The first channel run failed all four new cases because the source schema and public helper were absent. The three-file tracer then passed 16 cases twice before AI chat work began. The AI regression failed all five cases on the missing public helper.

### Corrections

1. The initial AI run with implementation passed 18 existing cases and failed five new cases. PostgreSQL rejected an ambiguous outer organization column. Qualifying both outer membership columns fixed the correlation. All 23 cases passed.
2. An additional regression failed one of five cases when the first eligible turn changed outside the eight displayed lines. The revision now binds all eligible turn identities and revisions in the snapshot. The final 24 cases including the transfer preview passed with the correction. A platform launch notice leaves the revision unchanged.

## Local checks

Node 24.22.1 and pnpm 12.8.1 ran in the isolated projection. Database groups ran serially using disposable synthetic tenants and application-role transactions. Setup and observations used fixture privileges. The private receipts include the elapsed time with local admission and the log SHA-256. Vitest duration excludes queue time.

```sh
M=apps/api/src/modules
C=packages/contracts/src
integration() { pnpm exec vitest run --project integration --maxWorkers 1 "$@"; }
integration "$M"/{chat/access,ai-chat/grants,chat/delg-transfer-source,ai-chat/delg-transfer-grant,transfers/delg-transfer-preview,chat/quotes-viewer,ai-chat/incognito-canary}.int.test.ts
integration "$M"/chat/work-origin.int.test.ts
integration "$M"/chat/{work-origin,access,threads}.int.test.ts
integration "$M"/ai-chat/work-origin.int.test.ts
integration "$M"/ai-chat/{work-origin,grants,delg-transfer-grant}.int.test.ts
integration "$M"/{ai-chat/work-origin,ai-chat/grants,ai-chat/delg-transfer-grant,transfers/delg-transfer-preview}.int.test.ts
integration "$M"/{work-session/start,work-session/visibility,work-session/proposals,agent-channel/cards}.int.test.ts
integration "$M"/ai-chat/{multiplayer,queue}.int.test.ts

pnpm exec vitest run --project unit --maxWorkers 1 apps/api/src/conversation-kinds.guard.test.ts "$C"/{chat-workspace,chat-quote,chat-secret,ai-chat,contracts}.test.ts
pnpm exec biome check "$M"/{chat,ai-chat}/{index,work-origin,work-origin.int.test}.ts apps/api/src/testing-work-launch.ts "$C"/{chat,work-launch}.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
```

| Check | Result | Elapsed seconds | Vitest seconds |
| --- | --- | ---: | ---: |
| preflight | 28 passed (28) | 130.138 | 68.56 |
| channel-red | 4 failed | 41.443 | 12.33 |
| channel-green | 16 passed (16) | 36.265 | 28.24 |
| channel-format | Passed | 0.747 | - |
| channel-lint | Passed | 0.149 | - |
| channel-unit | 132 passed (132) | 2.833 | 2.46 |
| channel-repeat | 16 passed (16) | 25.924 | 25.54 |
| ai-red | 5 failed | 11.915 | 11.49 |
| ai-format | Passed | 0.206 | - |
| ai-green | 18 passed, 5 failed | 30.710 | 30.31 |
| lint | Passed | 0.153 | - |
| contracts-unit | 132 passed (132) | 2.241 | 1.95 |
| ai-correlated | 23 passed (23) | 30.273 | 29.90 |
| api-types | Passed | 37.200 | - |
| ai-window-red | 4 passed, 1 failed | 12.487 | 12.03 |
| ai-window-format | Passed | 0.222 | - |
| final-lint | Passed | 0.292 | - |
| ai-window-green | 24 passed (24) | 50.002 | 48.03 |
| final-unit | 132 passed (132) | 2.909 | 2.58 |
| launch-L | 110 passed, 1 failed | 58.772 | 58.30 |
| billing | 30 passed (30) | 64.632 | 64.10 |

All suites ran without skips. The typecheck passed before the final eligible-turn revision change. The final source lint and unit checks passed after that change.

## Open qualifications

Group L passed 110 of 111 cases. The existing `work-session/start.int.test.ts` case for the module’s bound start method constructs a second module and trips the duplicate replay guard. The coordinator reports that 10-21 reuses the built module. This projection predates that fix. Repeat group L on the combined tree.

The local candidate has no Git metadata. There were no commits, global planning updates, new dependencies, endpoints or storage. The coordinator will repeat the source and caller checks after Phase 11, including final types and `pnpm verify` on the exact combined tree before any commit. Browser acceptance and destination rights remain outside these two source tasks.

## Evidence

- Source digest `04769e1055f55c520663b17ed9c716b45e5b1b41d94a4c70effe7e622d73f4df`
- Sorted nine-file manifest SHA-256 `415ccebe0477a74ca3b36981ae426f7d142bc22b57af9f03b0cfab070ae71849`
- Check receipts SHA-256 `9a5c34b26b7eb67e5413c331b3df768f56bf2b784d34580b6aaa35874a9bd610`

## Self-Check: PASSED

All nine source hashes, the ordered digest, the source list and all 21 log receipts matched the files on disk. Group L remains open for integration.
