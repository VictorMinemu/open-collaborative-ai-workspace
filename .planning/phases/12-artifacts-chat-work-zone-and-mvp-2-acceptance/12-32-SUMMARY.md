---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "32"
subsystem: e2e
status: complete
requirements: [ART-01, ART-02, ART-04, ART-05, ART-06]
requirements-completed: []
tags: [chat, work-zone, web, artifacts, accessibility]
requires:
  - phase: 12-29
    provides: Live Work Zone launch and result cards
  - phase: 12-30
    provides: Protected artifact transport and paired host support
  - phase: 12-31
    provides: Synthetic signed project, requester and reviewer fixtures
provides:
  - Browser journeys for a channel and its thread
  - Browser journeys for AI admission, denial and original result delivery
  - Reusable keyboard and file checks for the Compose acceptance run
affects: [12-34]
tech-stack:
  added: []
  patterns: [server-owned receipts, live membership checks, isolated browser contexts]
key-files:
  created:
    - e2e/support/launch-browser.test.ts
    - e2e/support/launch-browser.ts
    - e2e/tests/chat-work-zone.spec.ts
  modified:
    - apps/web/components/work-zone/new-session-dialog.tsx
    - apps/web/components/work-zone/chat-launch.test.tsx
key-decisions:
  - Bind each card to the independently observed requester, source, session and generation.
  - Exercise reviewed AI permissions at both the original ceiling and the current decision.
  - Issue a private receipt only when every named success and denial has been observed.
duration: 117min
actuals:
  tokens: 30771
  tasks: 2
  commits: 0
---

# Phase 12 Plan 32 — Chat launch and return to the original AI conversation

The new browser test exercises a channel, a thread in that channel and an AI chat at 1440 and 390 pixels. It uses real application requests and events with a disposable signed host. The integrated browser and database runs are recorded below.

## Revision and scope

Preparation began at 16:37:12 UTC on 2026-12-17. The original revision is `7c18af89e33f1554273d541225fdecd373d4eaea`. The 7,219-file projection `graph-1232a` has SHA-256 `a599ad983454e61f3965cec02d5d5fd8210cc5c3b856bc26faa27c4124880da6`. The three-path launch tracer had SHA-256 `bf38a1127230184fed396f456634200d7216d7bcdc3d4ad0707fed59ffaccbdb`. The five preparation paths have SHA-256 `98efd208a1fd335d7e4c9e74bc1292dd7b566a9053f1cd72ce3e4ad35562143b`. Their unified changes contain 123081 characters with 2842 added lines and 7 removed lines. The local checks also used hash-verified actor, browser and observer fixtures from the parallel work. Those inputs remain with their respective authors.

## Coverage

1. The requester selects the project, host, mode and model by keyboard. Two real submissions and a dropped response test operation recovery. A second reader checks the live card, reconnect, Open, Follow, duplicate action and Unfollow. The suite checks an unrelated person separately. It requires an independent refusal of the fake runtime's write and observes shutdown before the next session.
2. A different host owner accepts or rejects a pending AI launch. Other cases cover withdrawal, deadline, host replacement, deactivation, source change and lost membership. The adapter records the admitted prompt in memory. The requester checks attribution, consent, permitted text and file rights. The script compares the result and exact revision across the detached and refreshed AI chat, verifies the SHA-256 of the authorized download and attempts the old read again after access changes.
3. The proof guard precedes private setup. A new profile-bound receipt uses exclusive creation and owner-only mode. It contains the run, revision and build plus closed sets of success and denial flags. Source material, account identifiers and addresses stay outside it. The checks cover accessible names, focus restoration, 200% text, reduced motion and both themes.

## Test-first evidence

| Selection | First failure | Later observation |
| --- | --- | --- |
| Launch binding and guard | 2 failures in 0.983 s before the helper existed | 3/3 in 0.946 s and again in 0.983 s |
| AI identity and evidence | 2 failures and 3 passes in 1.088 s before the AI checks existed | 5/5 in 1.031 s |
| Independent write consent | 1 failure and 5 passes in 1.158 s | 6/6 in 0.855 s |
| A channel and its thread | 1 failure and 6 passes in 0.830 s | 7/7 in 0.882 s |
| Returning from review | 1 failure and 10 passes in 4.536 s | 11/11 in 2.436 s |

The completed unit selection includes a claimed private run with no TLS receipt. It passed 14/14 in 1.315 s with zero skips. The web regression selection passed 98/98 in 4.477 s. Web TypeScript passed in 8.641 s. Biome passed on all five paths in 0.263 s. The E2E TypeScript project passed in 5.259 s. Times include process startup. Selections overlap. These checks exercise helpers and types. They cannot establish a successful browser journey.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/launch-browser.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/chat-launch.test.tsx apps/web/components/work-zone/new-session/surfaces.test.tsx apps/web/lib/new-session-start.test.ts apps/web/lib/work-launch.test.ts
pnpm exec biome check e2e/tests/chat-work-zone.spec.ts e2e/support/launch-browser.ts e2e/support/launch-browser.test.ts apps/web/components/work-zone/new-session-dialog.tsx apps/web/components/work-zone/chat-launch.test.tsx
pnpm exec tsc --noEmit -p apps/web/tsconfig.json --incremental false
pnpm exec tsc --noEmit -p e2e/tsconfig.json
```

## Deviations and open qualifications

- The organization rejects an identical channel name. The test requires the actual 409, then checks two legal neighboring names and identical text under different roots.
- The first combined browser attempts caught an ineligible organization role for a project lead and duplicate membership for the project creator. The actor fixture now uses an eligible lead. This test reads all four current roles and avoids re-adding the creator.
- The next desktop attempt lost focus on Back. The narrow screen could not focus the folder row. The coordinated web change moves focus once after React mounts the draft. The keyboard journey uses the open chip's second Down arrow and retains the focus and text checks when leaving review.
- The observer advances only the pending synthetic AI deadline in the disposable database. The application still decides expiry. Generation evidence counts all recorded attempts in that AI chat, including unsuccessful ones. It also checks usage and queue state. A direct provider transport count is unavailable.
- ADR-0098 prevents AI collaborators from acquiring the creator's file access. The script checks a preview-only launch even after a later grant and a separate launch with preexisting download eligibility. The mandatory self-recipient has no mutable share action. The script removes and restores that exact download permission and separately revokes source access. Cross-person share removal belongs to the independent file journey.

The sixth cut observes channel closure, cleared projections and resubscription without a reload. The seventh scopes the separate management rule to the synthetic creator on this disposable project and verifies that no other reader inherits it. Adjacent agent card and AI multiplayer journeys create a second administrator and need a separate fresh workspace. The eighth cut verifies live subscription, marker, browser history response and visible region independently after the isolated desktop run confirmed a server projection without a matching rendered card. The ninth cut bounds browser completion, checks the viewer, real state and exact follow command, and permits a transport abort only after the committed transition. Idempotent replay still requires a strict successful response. The tenth cut uses Home and arrow keys within the phone sheet and verifies each focus move. The coordinator observed a genuine keyboard focus escape and owns that product fix. The eleventh cut requires the dialog to reject the shortened deadline. The same tab must then recover the expired request through its original operation, with the new time and revision confirmed and no duplicate launch, prompt or generation.
## Integrated verification on 17 December

The first combined browser group exposed a test dependency. Two adjacent journeys add an administrator. That person was absent from the launch review, so the application refused the launch. The original audience check stayed in place. We used two fresh databases and the same production web build for the final runs. Both used one worker, zero retries and no traces. The source projection was `2d3ab11c831d02e219a7a2206ac4ff8acfe386694177e5538d0cb09a5d4b1438`, and the SHA-256 of the web build identifier was `187809656e558dcd0dbb1194a318b0fef54ddda5db11dcc8a5a3e1873fca83a2`.

| Local selection | Result | Elapsed |
| --- | --- | --- |
| Chat to Work Zone, channel, thread and AI return | Desktop and phone plus setup, 11,197 recorded steps | 247.344 s |
| Agent cards, AI multiplayer day and Work Zone | Eight cases plus setup, 1,557 recorded steps | 111.115 s |
| Handoff races and chat admission | 12 and 24 database tests | Within an 85.961 s group |

The phone menu now transfers focus when opened. A regression checks that the next Down arrow stays in the menu. The change passed the 90-test web selection. Repeated playback of a persistent session change could also clear a freshly restored card. Each signed-in client now processes a given durable sequence once. A new login starts independently and live ephemeral updates still take effect. The follow-up regression failed in one of 19 cases before the correction.

The final browser helper verifies the selected session and exact server transition when a refresh supersedes the first Follow response. A second, idempotent request must complete successfully. It also verifies the entire reviewed notice. These checks first failed in 2 of 16 cases and the expanded group passed 47 of 47. This correction supersedes the preparation snapshot of the helper and its test.

## Self-Check

Both widths completed on the first attempt in each clean group. Server-side evidence and the browser checks remain separate from signed installation and physical operator review. The [phase validation record](12-VALIDATION.md) tracks repository-wide verification.
