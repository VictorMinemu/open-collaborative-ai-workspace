---
phase: 10-worksession-core
plan: "14"
status: complete
subsystem: work-zone
tags: [work-zone, web, queue, steering, desktop, postgresql]
requires:
  - phase: 10-13
    provides: Attempt-bound delivery, operation receipts, targeted Stop and authorized fallback
provides:
  - Stable submissions and one targeted instruction from the shared composer
  - A coherent waiting set with current item actions and a revision check on every change
  - A typed refresh response for older clients and exact packaged operation shapes
affects: [work-session, web, desktop, agent-channel, phase-11]
tech-stack:
  added: []
  patterns:
    - Capture the displayed row, revision and attempt before sending.
    - Preserve later timeline events when a complete queue read catches up.
key-files:
  created: []
  modified:
    - apps/api/src/modules/agent-channel/work-session-calls.ts
    - apps/api/src/modules/agent-channel/work-session-control.int.test.ts
    - apps/api/src/modules/agent-channel/work-sessions.ts
    - apps/api/src/modules/work-session/bot-files.int.test.ts
    - apps/api/src/modules/work-session/bot-sessions.ts
    - apps/api/src/modules/work-session/prompt-identity.int.test.ts
    - apps/api/src/modules/work-session/queue-order.ts
    - apps/api/src/modules/work-session/queue-version.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/steer.int.test.ts
    - apps/api/src/modules/work-session/steer.ts
    - apps/api/src/testing-workzone.int.test.ts
    - apps/api/src/testing-workzone.ts
    - apps/api/src/testing.ts
    - apps/api/src/workzone.int.test.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/web/components/work-zone/agent-bar.tsx
    - apps/web/components/work-zone/composer.tsx
    - apps/web/components/work-zone/event-stream.tsx
    - apps/web/components/work-zone/prompt-state.ts
    - apps/web/components/work-zone/queue-panel.tsx
    - apps/web/components/work-zone/queued-bubbles.test.tsx
    - apps/web/components/work-zone/queued-bubbles.tsx
    - apps/web/components/work-zone/session-view.test.ts
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/components/work-zone/timeline-model.test.ts
    - apps/web/lib/use-live-session.test.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/tests/work-zone-steer.spec.ts
    - e2e/tests/work-zone.spec.ts
    - packages/contracts/src/desktop-operations.ts
key-decisions:
  - Use one command per user intent and never replay a conflicting edit automatically.
  - Keep the permission and authorship decisions ahead of the refresh response.
  - Use each persisted tool claim for a sponsored operation, preserving the approval ID for proposals.
requirements: [WZ-05, WZ-06, WZ-04, WZ-03]
requirements-completed: []
duration: "39m 18s"
completed: "2026-12-16"
actuals:
  tokens: 32845
  tasks: 3
  commits: 0
---

# Phase 10 Plan 14 — Shared Work Zone queue and client migration

**The web and packaged clients send one operation per intent. Both queue displays use the current authorized read, and the API refuses stale updates before changing the queue.**

Started 2026-12-16T02:52:31Z and finished 2026-12-16T03:31:49Z. The coordinator owns the combined requirements, project records and commit gate.

## Delivery

1. The shared hooks keep the operation ID, delivery, attachment order, learning choice, exact attempt and expected revision across an uncertain submission. An explicit rejection ends that intent. Queue, direct Steer and interruption with text each issue a single submission. Stop alone addresses the displayed attempt. The composer still treats slash commands, learning and uploads separately. Recognized positive integration clients retain the original key and versions for retries. Explicit input, denied probes and raw requests keep their wire values.
2. The side panel and timeline derive the same waiting order, with a reserved item and the server's priority bands. Each affordance uses the viewer's corresponding row action. Opening an edit captures its versions. A conflict refreshes detail without replaying text. A gap, partial revision or audience change invalidates the private actions and attempt. Loss of read clears pending operations and removes the stale view.
3. The API answers earlier queue clients with HTTP 409 and `refresh_required`. Invalid targets and unrecognized fields remain invalid. Prior access, author and unsupported-Steer decisions still apply. An explicit queued Steer is serialized by operation and replays its original row. Sponsored starts and follow-ups use the approved tool call's persisted ID. The existing proposal path uses the human approval's ID. The desktop permits only the reviewed body shapes, checks returned identities and presents only local messages for recognized conflicts. Paired submission still obtains its own origin proof.

## Tested source identity

All 7,022 nonplanning inputs matched parent graph `bac44a060cfbdccef67afe3b08eba0c52e55c629c7078043be6c425bddf2180c`. The 34 original source inputs hashed to `818f1903ee04852b90ea0442235548249a9e6498ac7ec8325dc9ca6b2f2f134b`. A group digest covers each sorted relative path, NUL, raw bytes and NUL. It excludes this summary. The 131,377-character unified diff estimates 32,845 tokens on the plan scale.

| Source or record | SHA-256 |
| --- | --- |
| First passing tracer, eight files | `f35ba25b873e2afbf02ad454cd5dba62c396261eabc999158478ccb466b2bf28` |
| First browser candidate | `e857e6177306eb53d7627b5939abc7aa5307f2f28aa121b421b2691a6878b6c9` |
| Final 14 planned files | `b03dd212e1715cc074e178bf4d3964dfdd7eacacb44e7be558aea4ae12c87df0` |
| Final 20 approved additional files | `ae3a8265aa3435d108ff668667daca80372728c64f8884b4e6756c64db32053f` |
| Second browser candidate, 33 files | `38e214ce5b9ae7da4840cb8f149970429094044ba42f37d0ba5d0d0626aa1681` |
| Final 34 files after a test-only update | `9c0f4e02397daf22d7d4eaeeab0ff1d5516be08ac322f7fd84dae14cb8f962a6` |
| Sorted per-file manifest `sources.sha256` | `8f5069efc730fa4f7ff30116945c434d5199b56281e01d0557d2339d642de15c` |
| Local test receipts `checks.tsv` | `ebb8ad296309c272be072ac66eef03af9924588a5f94063e8f4b8770e61757bb` |

## Verification

Counts below describe individual runs. The named controls overlap. Every passing selection ran without filtered or skipped tests.

| Stage | Result |
| --- | --- |
| 1. Before migration | Four web assertions failed among 127. The TestClient lacked the operation ID in one of eight integration cases. Two follow-up failures exposed missing individual queue and cancellation grants in the synthetic positive setup. |
| 1. Tracer and feedback repeat | Web 127/127 in 2.31 s and 2.47 s. Five integration files 106/106 in 75.93 s and 79.72 s. First-prompt controls 119/119 in 4.05 s. Daemon 253/253 in 80.16 s. |
| 2. Before coherent reads | Five of 97 web assertions failed on order, action visibility or stale updates. Separate checks caught a pending removal and a stale viewer projection. |
| 2. After changes | Six web files 227/227 in 6.50 s. Work Zone 26/26 in 25.12 s. Daemon 253/253 in 81.57 s. The six positive API suites passed 110/110 in 110.32 s before switching enforcement. |
| 3. Before enforcement | Three desktop cases failed among 59. A targeted negative run exposed missing refusals and omitted shared setup for one case. The full Work Zone file independently reproduced the unwanted mutation with 25/26 passing. A later focused direct control returned 400 for missing identity instead of 409. |
| 3. After enforcement | Seven API suites including the explicit queued-Steer receipt passed 143/143 in 117.77 s and 143/143 in 118.00 s after the direct-control correction. Desktop 59/59 in 1.30 s. |
| Sponsored, proposal and original identity checks | Five files 139/139 in 90.54 s. Seven files after the switch passed 152/153 in 102.41 s. The remaining case treated reuse of a request object as two intents. Its full file passed 8/8 in 16.11 s after checking the keyless refusal and using two explicit operation IDs. The ordered attachment assertions remain intact. |
| Q, R, S and U | Nine additional integration files 72/72 in 91.37 s including replay, audience and approval controls. Runtime Q 723/723 in 97.05 s including daemon. U 94/94 in 9.69 s. The main group covers the S start and Work Zone checks. |
| Read overtaken by a later message | A targeted case first lost the active attempt. A second check showed that accepting the late response also needed its event prefix. Each failed with 8/9 passing. The corrected reducer passed 9/9, then the twelve web files passed 347/347 in 7.59 s. |
| Type and formatting checks | API, web, desktop, contracts and E2E type checks passed. Biome checked all 34 files. The 13 style suggestions were on unchanged lines. |

The two filtered negative runs excluded 87 and 31 cases respectively. The complete suites passed afterwards. The first web compilation caught an overly narrow error callback, and an intermediate format check caught a new assertion awaiting formatting. Both were corrected. On the first candidate the coordinator reported that both Work Zone journeys and mobile Steer passed. Desktop Steer failed before the direct submission. After the read-order correction, the coordinator confirmed all four desktop and mobile cases plus setup in 86.614 s. Application and E2E files stayed byte-identical after that pass. Only `prompt-identity.int.test.ts` changed.

### Reproduction

Run the commands from the repository root with the same pinned dependencies and one worker. The local serial database slot guarded integration commands. The compiler slot guarded type checks and larger unit groups. `MANIFEST` names the sorted source manifest. The coordinator ran the isolated browser command separately.

```bash
W=apps/api/src/modules/work-session
A=apps/api/src/modules/agent-channel
C=apps/web/components/work-zone
L=apps/web/lib
D=apps/local-runtime/src
S=apps/api/src/workzone.int.test.ts
T=apps/api/src/testing-workzone.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 "$L/workzone-queries.test.ts" "$C/steer.test.ts"
pnpm exec vitest run --project integration --maxWorkers 1 "$T" "$W"/{turn-mode,bot-dispatch,start}.int.test.ts "$S"
pnpm exec vitest run --project integration --maxWorkers 1 "$S"
pnpm exec vitest run --project unit --maxWorkers 1 "$D/daemon.test.ts"
pnpm exec vitest run --project web --maxWorkers 1 "$L/use-live-session.test.ts" "$C/queued-bubbles.test.tsx" "$C/session-view.test.ts"
pnpm exec vitest run --project integration --maxWorkers 1 "$T" "$W"/{turn-mode,bot-dispatch,start}.int.test.ts "$S" "$W"/{queue-version,steer}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$A"/{work-session-control,work-sessions}.int.test.ts "$W"/{bot-start,bot-files,proposals,prompt-identity,interrupt-order}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W/prompt-identity.int.test.ts"
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/realtime-presence.int.test.ts "$W"/{delivery-batching,mcp-replay,folder-reconnect,browser-approvals,action-grains,slash,permission-templates,dispatch-authority}.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/{work-session,work-steer}.test.ts "$D/git.test.ts"
pnpm exec vitest run --project unit --maxWorkers 1 "$D"/{claude/claude-runtime,codex/codex-runtime,daemon,device-link}.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project web --maxWorkers 1 "$L"/{workzone-queries,use-live-session,growth-input,new-session-start}.test.ts "$C"/{queued-bubbles.test.tsx,session-view.test.ts,steer.test.ts,timeline-model.test.ts,image-gate.test.ts,new-session-dialog.test.ts,control-surface.test.tsx,work-memory.test.tsx}
pnpm --filter @ocw/api run typecheck
pnpm --filter @ocw/web run typecheck
pnpm --filter @ocw/desktop run typecheck
pnpm --filter @ocw/contracts run typecheck
pnpm run typecheck:e2e
pnpm exec biome check --max-diagnostics 160 $(cut -c67- "$MANIFEST")
bash scripts/e2e-isolated.sh e2e/tests/work-zone.spec.ts e2e/tests/work-zone-steer.spec.ts
```

## Deviations from plan

1. **Rule 2.** The approved test helper, versioned mutation tests, related component hooks and timeline state needed the same envelope, per-row grants and order as the two displays. The synthetic positive setup supplies the precise missing grants and proves the initial refusal. Two direct file tests supply their synthetic trusted action IDs.
2. **Rule 2.** The existing agent claim wrapper now returns the trusted call ID to the two submission paths. Other operations keep the existing refusal contract. The queued-Steer receipt, author check and packaged operation map required edits in their owning modules. No database migration or new capability was added.
3. **Rule 1.** The direct control route now classifies missing keys or revisions after authorization. A named attempt is still mandatory. The first browser cut also exposed the timing of a detail read overtaken by another event. The reducer now keeps the later cursor, events and live approval updates. It requires the read to cover the latest queue and authority change. A later gap, visibility change or prompt prevents the stale read from restoring controls.

## Handoff and limits

An uncertain request can be retried only with the same operation and payload. A 409 needs a new read and a fresh decision. A reconnect never automatically submits a write. The Phase 11 queue redesign remains separate. No real providers, personal accounts, external CI, native installation or hardware qualification were used. The non-Git copy has no commits or global planning edits. The coordinator must run `pnpm verify` against the complete joined tree before committing.

## Self-Check: PASSED

All 34 source files and their hashes matched the private handoff. All other parent inputs retained their original hashes. No extra source files, unfinished features or new test skips were found.
