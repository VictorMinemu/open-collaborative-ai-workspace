---
phase: 10-worksession-core
plan: "16"
status: complete
subsystem: work-zone
tags: [lifecycle, device-link, recovery, approvals, queue, web]
requires:
  - phase: 10-14
    provides: Queue order, issued-attempt identity and delivery receipts
  - phase: 10-15
    provides: Approval deadlines, live admission checks and confirmed retirement
provides:
  - Separate lifecycle transitions for admission, controllers, the platform and the device
  - Recovery based on authenticated inventory, checkout evidence and durable command outcomes
  - A localized offline time across refresh and stale session updates
affects: [work-session, device-link, web, phase-11]
tech-stack:
  added: []
  patterns:
    - Lock the session and validate the state before updating the stream cursor.
    - Keep omitted inventory separate from confirmed process loss.
    - Preserve server time across reconnections until evidence confirms the return.
key-files:
  created:
    - apps/api/src/modules/work-session/lifecycle.int.test.ts
    - apps/api/src/modules/work-session/recovery.int.test.ts
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/resume.int.test.ts
    - apps/api/src/modules/device/runtime-self-update.int.test.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/power-resume.int.test.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/states.ts
    - apps/api/src/testing-device.ts
    - apps/api/src/testing-workzone.ts
    - apps/api/src/workzone.int.test.ts
    - apps/web/components/work-zone/meta.test.ts
    - apps/web/components/work-zone/meta.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/lib/use-live-session.test.ts
    - apps/web/lib/use-live-session.ts
    - packages/contracts/src/work-session.ts
  verified-unchanged:
    - apps/api/src/modules/work-session/folder-reconnect.int.test.ts
key-decisions:
  - Keep disconnected sessions parked through an unconfirmed launch and through missing inventory.
  - Preserve accepted queue order and never replay an uncertain ordinary send after confirmed process loss.
  - Require supported permission mode, current admission and recorded checkout before automatic provider resume.
requirements: [WZ-01, WZ-13, WZ-14]
requirements-completed: []
duration: "37m 4s"
completed: "2026-12-16"
actuals:
  tokens: 28281
  tasks: 3
  commits: 0
---

# Phase 10 Plan 16 — Work Zone lifecycle and recovery

**The first committed offline time survives refresh. A matching host can reattach to the original session, while an unknown inventory keeps waiting work in the cloud.**

Execution began at 2026-12-16T12:43:33Z and ended at 2026-12-16T13:20:37Z. The coordinator owns the combined source, state and commit gate.

## Delivery

1. The transition table separates draft admission, routine platform changes, device reports and explicit reopen. The service validates each device transition under the session lock before appending an event or advancing its cursor. Repeated idle reports can obtain their receipt without duplicating a transition. A matched late completion can settle its issued prompt without reviving a terminal session. The first completion writes `completedAt` once. Reopening clears it. Settlement stays independent. Archiving expires pending approvals.
2. A missing inventory parks ordinary sessions, even during the disconnect grace period. The hub withholds parked commands but preserves the dedicated retirement and folder protocols. A signed inventory proving survival restores the waiting, running or idle state. Confirmed loss expires obsolete approvals and supersedes commands for the old attempt. Only an unsent ordinary command or an explicit pre-execution refusal can return the same prompt to its place in the queue. An unjoined steer retains its established separate rule. A received or sent turn with an uncertain execution outcome fails without replay. Pending commands for a completed turn still require a real late receipt.
3. The header shows **Host offline since** with a localized `time` element. Missing historical evidence shows **Host offline** alone. Provisioning retains an earlier park time until the host returns. A stale state cannot clear that time. Stream gaps invalidate the view and hide stale actions until a fresh read. The participant keeps permitted queue operations while device effects wait.

## Source identity

The parent graph contains 7,025 files. Its digest uses the sorted path, NUL, file SHA-256 in hexadecimal and NUL. The plan group uses the sorted path, NUL, raw file bytes and NUL. The frozen group covers 18 changed files and the unchanged folder recovery test listed above. The summary and private evidence are excluded. The unified diff contains 113,121 characters, giving 28,281 estimated tokens on the plan scale.

| Record | SHA-256 |
| --- | --- |
| Parent graph after 10-15 | `1e33227dca02c9cbd6fbb3367f089de2c9dae57b36e6f17fae360354748283d2` |
| First passing tracer | `8c3d12aa4dd01dcc20f8649b64016da3f1282df113684ccd46ba4d37573db822` |
| Frozen plan group | `057db77941bd6b5897d52c7a78b66b8cde8168e75bf82f91819bd58083d5f8bc` |
| Sorted per-file manifest `sources.sha256` | `e76e4acc7cde7d59bda897c07e5c9c45c39f5ce2e5b1990406fcd1154f050bf9` |
| Local test receipts `checks.tsv` | `350c618eb00340c423b30902d3161653f12bec78083623c62f5ed68c021811f8` |

## Verification

Counts describe individual selections with overlap. Durations come from Vitest and exclude the wait for a local test slot. The full green runs skipped no cases.

| Stage | Evidence |
| --- | --- |
| Task 1 red | The first invocation selected no file. The initial fixture expected a missing branch where the authorized default was present. With that expectation corrected, all 3 cases failed on behavior in 13.49 s. Illegal states advanced the timeline, completion lacked its timestamp and archive left an approval pending. |
| Task 1 tracer | The first combined run passed 51/54 in 98.78 s. The default offline interval exceeded the fixture timeout. With the same 300 ms grace used by the integration harness, the lifecycle file passed 3/3 in 17.25 s. The tracer and repeat both passed 54/54 in 57.50 s and 52.55 s. Wake, completion and drain checks passed 36/36 in 46.03 s. The daemon passed 255/255 in 96.38 s. |
| Task 2 red | The first group exceeded the per-owner pairing limit. Isolating the principal groups reproduced 9 failures in 14 cases in 38.19 s. Missing inventory and absent checkout or mode evidence permitted launches. Uncertain sends returned to the queue. Four old expectations failed in 55 cases in 133.31 s. |
| Task 2 recovery | The first focused run passed 15/16 in 46.57 s. A stale interrupt reached the replacement. Closing that command on confirmed loss produced 35/35 in 117.31 s. The first compatibility run passed 40/47 in 109.75 s because the checkout fixtures shared a writer. Separate worktrees preserved the exclusive checkout rule and produced 47/47 in 62.54 s. The daemon passed 255/255 in 100.08 s. |
| Refusal ordering | All 3 new device-refusal cases failed in 16.20 s with 10 unrelated cases filtered out. The complete recovery, turn-mode and agent settlement files passed 41/41 in 81.18 s after the correction. |
| Task 3 red and green | Five of 41 cases failed in 5.24 s. A second run before the component edit landed reproduced all five failures in 4.61 s. The complete header, live state and session view passed 41/41 in 4.84 s. Expanded web checks passed 181/181 in 6.31 s. |
| U and adapter Q | Contracts and Git passed 94/94 in 10.74 s and 13.75 s. Both runtime adapters, daemon and Device Link passed 726/726 in 114.90 s. |
| Frozen S, Q and R | S passed 52/52 in 45.70 s. Q passed 89/89 in 94.05 s. R passed 16/16 in 45.91 s. |
| Frozen lifecycle and inventory | Lifecycle passed 28/28 in 37.46 s. Recovery passed 38/38 in 103.41 s. |
| Static checks | Early type checks caught an unparsed project acknowledgement and two component exports before implementation. API, web and contracts type checks passed. Biome checked all 19 frozen paths with no fixes or warnings. |

### Reproduction

These selections use pinned local dependencies. The PostgreSQL and compiler slots serialized each class of checks. `MANIFEST` refers to the sorted per-file manifest above.

```bash
M=apps/api/src/modules
W=$M/work-session
D=apps/local-runtime/src
P=packages/contracts/src
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{lifecycle,admission,settle}.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$M"/{agent-channel/work-session-wakes,memory-growth/memory-growth-completion,device/drain}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{recovery,power-resume,folder-reconnect}.int.test.ts "$M"/device/resume.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts "$M"/device/runtime-self-update.int.test.ts "$W"/approval-authority.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{recovery,turn-mode,settle-agent}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts "$W"/start.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{steer,turn-mode,bot-dispatch,browser-approvals}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/realtime-presence.int.test.ts "$W"/{delivery-batching,mcp-replay,folder-reconnect}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{lifecycle,admission,settle}.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$D"/{claude/claude-runtime,codex/codex-runtime,daemon,device-link}.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$P"/{work-session,work-steer}.test.ts "$D/git.test.ts"
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/{meta,session-view}.test.ts apps/web/lib/use-live-session.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/{meta,session-view,prompt-state,new-session-dialog}.test.ts apps/web/lib/{use-live-session,workzone-queries}.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
awk '{print $2}' "$MANIFEST" | xargs pnpm exec biome check
```

## Deviations from plan

- **Rule 1.** A previous interrupt survived a lost runtime. Confirmed loss now supersedes it. A later refusal after an observed start also returned the prompt to the queue. That contradictory result now fails the turn and parks later work until new evidence arrives. A genuine refusal before execution can retry with the original grant ceiling. When provider evidence is missing, this explicit refusal and a deliberate terminal reopen can begin a fresh thread while retaining cloud history.
- **Rule 2.** The coordinator approved the three existing compatibility suites and two fixture helpers listed in the source record. Recovery fixtures now opt into checkout and runtime evidence. Other fixtures retain their previous defaults. Unissued, sent without a receipt and acknowledged without a start report have separate assertions.
- **Rule 3.** The tests split pairing groups across fresh disposable organizations, used a deterministic grace interval and kept concurrent writers on separate worktrees. Production limits and machine configuration are unchanged.

## Handoff and limits

The tests used synthetic principals, signed local peers, simulated adapters and disposable PostgreSQL and Redis. The existing private-folder closure and confirmed approval retirement rules remain in force. The separate, explicit scratch-to-project conversion workflow is outside this reconnect change.

This projection does not establish native desktop acceptance. A physical sleep and app restart with two controllers on a qualified desktop remain untested here. No live account, provider traffic, external CI or real desktop was used. The coordinator owns browser continuity, the independent approval refresh changes in the same live-session hook, the combined `pnpm verify` gate and global planning records. This isolated projection has no Git metadata or commits.

## Self-Check: PASSED

All 19 source paths match the sorted manifest and plan digest. The 18 changed paths match the permitted source set. All 41 local test receipts match their logs. The complete green selections have no skipped cases. The source scan found no new stubs or disabled tests. No plan commits were expected in this projection.
