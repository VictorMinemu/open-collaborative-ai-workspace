---
phase: 10-worksession-core
plan: "13"
status: complete
subsystem: work-zone
tags: [prompt-delivery, queue, usage, device-link, postgresql]
requires:
  - phase: 10-12
    provides: Serialized prompt edits, ordered waiting set, one reserved slot and stable attempt receipts
provides:
  - Targeted steer with an authorized fallback and original operation replay
  - Independent stop and replacement outcomes, including a receipt-only reconnect
  - Attempt-aware daemon controls and a single usage reservation on an own-turn start
affects: [10-14, work-session, local-runtime, contracts]
tech-stack:
  added: []
  patterns:
    - Compare the active prompt, execution grant and queue revision under the session lock.
    - Bind a control to a negotiated signed connection and check it again before delivery.
    - Reserve independent usage under the durable steer command ID after verified start.
key-files:
  created:
    - apps/api/src/modules/work-session/interrupt-order.int.test.ts
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/execution-grant.ts
    - apps/api/src/modules/work-session/prompt-identity.ts
    - apps/api/src/modules/work-session/queue-order.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/modules/work-session/steer.int.test.ts
    - apps/api/src/modules/work-session/steer.ts
    - apps/api/src/testing-device.ts
    - apps/local-runtime/src/claude/claude-runtime.test.ts
    - apps/local-runtime/src/codex/codex-runtime.test.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/work-session.test.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - Use requestedMode for submission and keep delivery on the adapter wire.
  - Give an independent steer its own attempt only on a matching start event.
  - A negotiated replay of an uncertain stop can collect a receipt only.
requirements: [WZ-06, WZ-05, WZ-04]
requirements-completed: []
duration: "36m 21s"
completed: "2026-12-16"
actuals:
  tokens: 29902
  tasks: 3
  commits: 0
---

# Phase 10 Plan 13 — Steering, stopping and replacement

**The API and Local Runtime bind a steer or stop to one active attempt. A replacement waits for the original receipt, the stop outcome and the end of every joined instruction.**

Started 2026-12-16T02:15:10Z and completed 2026-12-16T02:51:31Z. This record covers the isolated local plan. The coordinator owns the combined requirements, client migration, project records and commits.

## Delivery

1. A direct control includes the operation ID, displayed active prompt, attempt and queue revision. The service consumes origin evidence before locking, replays the same immutable request under current authorization, and compares the turn under lock before making changes. It checks the runtime's own support, host consent, actor, original author and effective mode. Only absent runtime support with STEER, PROMPT, QUEUE and REORDER_QUEUE permits a single prioritized fallback. The explicit queued-steer endpoint keeps its existing refusal. Bots and attachments cannot join by this path.
2. Stop alone still accepts a bodyless request or an empty object, binding it to the current prompt and attempt under lock. Both target fields together request an additional comparison. A stop with text uses the prompt submission endpoint and also requires the queue and priority grants. The stop command and one reserved instruction commit together. Matching approvals expire. The device sees only the target and any required folder control. A reconnect asks for the original result without executing another stop. Delivery and settlement have distinct immutable audit events. The outcome records the original status, stop result and whether the replacement really started. Cancellation before start records no execution.
3. A signed hello and welcome negotiate `controlTargets: 1`. The daemon checks the exact running target before an interrupt and at each asynchronous steer admission boundary. It rejects old targets and unnegotiated controls. Service-enforced shutdown has its own marker, unavailable through the public stop route. A joined instruction inherits its parent's attempt and never reserves additional usage. An independent start checks the locked, issued command against its tenant, session, host generation, current account, author, prompt version and original execution grant. Its command UUID becomes the new execution ID. The direct runtime reserves once. A proxied runtime continues through the proxy. The next turn waits for the independent command's own acknowledgement.

## Source identity

All 7,021 nonplanning inputs matched the parent graph `590e72ca8a99fa680f8abb94b7003072e3b208b191f610e414e4e45e62b56333`. The existing 19 inputs to this plan hashed to `265629ffc4a5f10a01a262cb299b11467cb950ab4f38c38fde152383fe4c994c`. Each group uses sorted repository-relative UTF-8 names, a NUL, raw bytes and a trailing NUL per file. The summary is excluded.

| Checked group | SHA-256 |
| --- | --- |
| First tracer, 13 files | `8cb1180095d62ef681bdb8adc74dbbb675b6e3f93b4741477ffc70582f445145` |
| Stop and replacement, 14 files | `d7ea0e33d35964bad5e64df3196760e19fbe017b3cc1b11a8d9b6ca85b5ae95f` |
| Adapter and own-turn checks, 20 files | `98979ddf2f389e989ce55178756481e1938ccd25dab50e24c58072f60891d759` |
| Final plan paths, 13 files | `c6e19d36b0cd48528170372b9e886776e8de12946ad877ab61082586085ec4aa` |
| Seven reviewed supporting paths | `445db9f065a8989ca74224a569d6c08e009922a86f02ffd7e37924ba251fc8dc` |
| All 20 final sources | `837abaa287c6809d009b99722da86e131e1ac4e1d7228b8f4544f6615081b748` |
| Sorted per-file manifest, sources.sha256 | `69962394cf96c7000c982fa64a90eb65cbe2b4312972f7c586021cf04d6665bd` |
| Check results with individual log digests, checks.tsv | `0be61a7429c383e451a28711ffe0ea4dd56127edf10682cb51531cb70f8827f8` |

## Checks and timings

The runs used one worker, the prepared offline workspace, signed synthetic peers, disposable PostgreSQL and Redis and local adapter fixtures. The shared database and compiler slots serialized their respective groups. Suite durations below exclude waiting for those slots. Counts from overlapping groups are separate.

| Evidence | Passed | Failed | Filtered by test name | Duration |
| --- | ---: | ---: | ---: | ---: |
| 1. Request shape before implementation | 48 | 1 | 0 | 412 ms |
| 1. Steering before implementation | 26 | 2 | 0 | 41.02 s |
| 1. Tracer, then full repeat before expansion | 30 + 30 | 0 | 0 | 56.92 s + 50.39 s |
| 1. Work Zone, then unit controls | 26 + 343 | 0 | 0 | 28.61 s + 98.44 s |
| 2. Stop races before implementation | 0 | 4 | 0 | 15.99 s |
| 2. Initial receipt runs during correction | 1 + 1 | 7 + 7 | 0 | 80.35 s + 81.28 s |
| 2. Interrupt and relay order after correction | 8 | 0 | 0 | 37.11 s |
| 2. Work Zone, steer, permission templates and action grains | 77 | 0 | 0 | 89.77 s |
| 2. Unit controls | 343 | 0 | 0 | 96.39 s |
| 3. Independent start and replaced attempt before correction | 0 | 2 | 28 | 13.22 s |
| 3. Delayed controls and receipt scope before correction | 0 | 4 | 249 | 3.22 s |
| 3. Shutdown and actual replacement mode before correction | 4 | 2 | 0 | 15.51 s |
| 3. Steering and interrupt after correction | 36 | 0 | 0 | 60.49 s |
| 3. Both adapter fixture files | 428 | 0 | 0 | 6.45 s |
| 3. Focused daemon probe | 7 | 0 | 246 | 4.37 s |
| 3. Full eight-file unit group | 820 | 0 | 0 | 117.14 s |
| 3. Fourteen-file integration group before the last two receipt changes | 179 | 0 | 0 | 225.13 s |
| 3. Additional delayed receipt probes before correction | 1 | 2 | 34 | 29.85 s |
| 3. Final ten-file integration group after correction | 111 | 0 | 0 | 157.70 s |

The name filters isolated new probes. All affected files ran in full without skips. The tracer failed at contract validation before reaching the permission checks. The initial stop tests rejected all four control cases. The first receipt runs found text versus UUID comparisons in the settlement query and a type narrowing issue in the stop route. The independent-start probes then caught a missing grant, a join crossing a changed attempt, stale runtime delivery and a stop replay capable of executing work. The last two probes caught a missing queue barrier for an independent steer and a receipt lost after a temporary downgrade. Full tests include the normal late receipt, successful retries, different completion orders, pending approvals, denied grants, actor and tenant boundaries, host generation and prompt version changes, cancelled replacement, policy shutdown, account switches and usage coverage.

### Reproduction

From the repository root the integration and unit commands used the following inputs. Shell variables below avoid duplicating path lists. The isolated runner wrapped each command with its shared slot.

```sh
W=apps/api/src/modules/work-session
D=apps/local-runtime/src
C=packages/contracts/src
ZONE=apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W/steer.int.test.ts" "$W/queue-order.int.test.ts"
pnpm exec vitest run --project integration --maxWorkers 1 "$W/interrupt-order.int.test.ts" "$W/relay-order.int.test.ts"
pnpm exec vitest run --project integration --maxWorkers 1 "$ZONE"
pnpm exec vitest run --project integration --maxWorkers 1 "$ZONE" "$W"/{steer,permission-templates,action-grains}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{steer,interrupt-order}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{start,steer,turn-mode,bot-dispatch,browser-approvals}.int.test.ts "$ZONE" "$W"/{interrupt-order,relay-order,usage-receipts,usage-coverage,account-switch,dispatch-authority,queue-order,file-authority}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/{steer,interrupt-order}.int.test.ts "$ZONE" "$W"/{relay-order,usage-coverage,usage-receipts,account-switch,permission-templates,action-grains,queue-order}.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$C"/{work-session,work-steer}.test.ts "$D"/{daemon,git}.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$D"/{daemon,claude/claude-runtime,codex/codex-runtime,device-link,usage-receipts}.test.ts "$C"/{work-session,work-steer}.test.ts "$D/git.test.ts"
```

`pnpm --filter @ocw/<package> run typecheck` passed for `api`, `contracts`, `local-runtime`, `web` and `desktop`. The five serialized commands took 40, 92, 3, 8 and 3 seconds respectively, including slot waits. The generated web compiler cache was moved into the private evidence directory. Biome checked all 20 paths with no errors or warnings. The 13 information-only template-style suggestions in the pre-existing Claude fixture were left intact.

## Deviations from Plan

1. **Rule 2.** Use `requestedMode` for intent consistently with the prior public schema. The adapter wire retains `delivery`. The request tests and single queue writer in `work-session.test.ts` and `start.ts` keep the canonical operation, verified origin, permissions and one revision per submission.
2. **Rule 2.** The API hub, runtime Device Link and signed FakeDevice participate in explicit negotiation. A genuine earlier peer can opt out. An unselected capability never authorizes a control. The signed synthetic peer exercises policy stops independently of user controls. Other positive steer tests now start an actual targeted parent.
3. **Rule 1.** The outcome query in `prompt-identity.ts` compares text audit keys consistently, scopes the command to the original attempt and serializes with the durable receipt. The stop route narrows a validated target pair before use. The explicit queued endpoint retains its previous unsupported response.
4. **Rule 1.** The existing `execution-grant.ts` helper accepts the verified issued command identity only on an independent start. The hub holds the next turn for this command's acknowledgement. A temporarily downgraded connection cannot retire the pending request for an earlier signed stop.

## Handoff and limits

- An API replica must hold the current signed device socket to verify target support for a privileged action. A replica without that socket refuses the control. The client should refresh detail through the connection owner. A runtime without steering support permits a direct steer to take the next slot only when all queue and priority rights hold. Missing target negotiation alone creates no privileged delivery.
- For an uncertain submission response, retry the unchanged keyed request through the owner. A stale turn or queue revision needs fresh detail, user confirmation and a new operation. Never blindly repeat a bodyless stop after the displayed turn changes. A sent stop whose receipt was lost can collect only the original outcome from a capable peer. If the peer lost the outcome, the instruction stays parked pending reconciliation.
- The coordinated 10-14 switch still owns client envelopes, packaged request checks and mandatory mutation revisions. This slice preserves earlier supported callers.
- No live providers, personal accounts, browsers, native devices, external CI or deployment services were used. Hardware, signed release and end-to-end acceptance remain separate. The coordinator must pass `pnpm verify` on the exact combined tree before committing. This non-Git execution made no commits or shared state changes.

## Self-Check: PASSED

All 20 source paths and per-file digests matched the handoff. Every other parent input retained its original hash. No extra source files, new skips or unfinished features were introduced.
