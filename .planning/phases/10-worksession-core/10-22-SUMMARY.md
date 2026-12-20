---
phase: 10-worksession-core
plan: "22"
status: complete
subsystem: work-zone
tags: [follow, notices, realtime, digest, permissions]
requires:
  - phase: 10-21
    provides: Reader subscriptions, epochs, the bounded candidate query and owner-only notice catalog
provides:
  - Six source-checked updates for people who follow a session
  - Replayed, human-authored comments with explicit mention targets
  - Current visibility on private links, badges, daily summaries and delayed delivery
affects: [10-23, 10-24, 11]
tech-stack:
  added: []
  patterns: [owner-only notice writer, keyset batches, current audience resolver, typed session replay]
key-files:
  created:
    - apps/api/src/modules/work-session/follow.ts
    - apps/api/src/modules/work-session/follow-notices.ts
    - apps/api/src/modules/work-session/follow-notices.int.test.ts
  modified:
    - apps/api/src/lib/notices.ts
    - apps/api/src/modules/notice/digest.ts
    - apps/api/src/modules/notice/index.ts
    - apps/api/src/modules/notice/jobs.ts
    - apps/api/src/modules/notice/native-delivery.ts
    - apps/api/src/modules/notice/routes.ts
    - apps/api/src/modules/notice/service.ts
    - apps/api/src/modules/work-session/approval-notices.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/transcript.ts
    - packages/contracts/src/notices.ts
    - packages/contracts/src/realtime.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - Keep approval decisions with the existing approver resolver and suppress duplicate waiting alerts.
  - Reuse one persisted occurrence for every session parked in a confirmed device disconnect.
  - Resolve current owner eligibility before computing a page, badge, summary, state change or delivery.
requirements: [WZ-12, WZ-03, WZ-09]
requirements-completed: []
duration: 27min
completed: 2026-12-16
actuals:
  tokens: 18062
  tasks: 3
  commits: 0
---

# Phase 10 Plan 22 · Private updates for session followers

A Viewer can learn that a session needs a decision, follow its progress and receive a direct mention. The decision still requires independent approval authority. Leaving the audience or ending a subscription makes its old notices inaccessible, even after rejoining.

## Behavior and trust boundaries

1. The Follow routes share the session, member and audience lock sequence. A producer reads active candidates 100 at a time, checks each recipient with the existing session resolver and binds the occurrence, link and epoch through `app.insert_notice`. Actionable recipients come exclusively from `workApprovalRecipients`. Merging sorted recipient IDs keeps user streams in a consistent order. Waiting and successful prompt completion use their own approval and prompt IDs.
2. Each confirmed session completion or failure has a distinct audit occurrence. All sessions parked by one confirmed host loss share an occurrence, so an eligible reader receives one link per episode. Another disconnect can notify them again. The authenticated `POST /work-sessions/:id/comments` operation requires both read and comment. It accepts 1–2,000 trimmed characters and up to 20 explicit IDs, normalizes duplicates, checks the current audience and serializes retries by session, actor and operation ID. A changed retry conflicts. A separate system transaction reads the exact committed human event under the session lock and limits delivery to subscriptions already active when it was recorded. Plain text names and Device Link frames cannot register mentions.
3. The owner projection checks the active epoch, membership, read permission, mute and original occurrence before pagination, counts and state changes. A resolved approval disappears. Daily summaries rebuild their title and lines from eligible rows. A snooze worker discovers the owner in a discarded savepoint, then commits the due transition and its private event together after checking access as the owner. The existing mobile worker repeats the check before a generic alert. Only the authorized notice DTO adds `follow.recipientId`, `follow.sourceId` and `follow.event`. The subscription epoch stays internal. The personal stream uses the existing notice ID, kind and silent flag. Device alerts carry no session details.

## Test-first evidence

Times are elapsed seconds including local admission. Counts overlap. The named red filters omitted one unrelated case in `six-red` and two in `stale-red`. Every passing full-file run had zero skipped cases.

| Scope | First evidence | Passing evidence |
| --- | --- | --- |
| Catalog before producers | `pre-cat` passed 33 in 1.47 s. `pre-schema` passed 45 in 114.69 s. | Before expansion, `trace-repeat-cat` passed 33 in 0.60 s and `trace-repeat-schema` passed 45 in 28.92 s. |
| Viewer and approval | `wait-red` failed 1 in 191.18 s. The Viewer lacked a waiting notice while the independent approver received one. | `trace` passed 15 in 144.24 s. `trace-repeat` passed the same 15 in 34.35 s before any expansion. The read-only decision attempt returned 403. |
| Six sources | `six-red` failed 1 in 14.25 s. The comment endpoint returned 404 before it existed. | `six` passed 5 in 23.65 s including lifecycle. Concurrent comment retries, duplicate transitions and two sessions on a single device all produced one alert per occurrence. |
| Delayed reads and delivery | `stale-red` failed 3 in 13.71 s. An obsolete link returned 200, an ineligible summary was written and an eligible simulated delivery was missed. | `peer-proof` passed 5 in 47.60 s. `task3-final` passed 56 in 40.07 s including the digest and private inbox suites. Covered foreign organizations, another account, mute, lost membership, regrant, old epochs, unresolved sources, snooze and a generic simulated send. |

## Regression evidence

| Group | Passed | Seconds |
| --- | --- | --- |
| `t1-s` and `t2-s` | 26 and 39 | 26.70 and 48.04 |
| `t1-daemon` and `t2-daemon` | 267 each | 84.12 and 78.21 |
| `task3-u` | 396 | 104.32 |
| `live-web` and `notice-web` | 14 and 71 | 1.51 and 7.34 |
| `t3-s` | 59 | 68.95 |
| `access` | 54 | 54.26 |
| `replay` | 16 | 43.80 |
| `adj` | 35 | 31.11 |
| `parity` | 52 | 31.53 |
| `api-types` and `contracts-types` | Both type checks | 46.38 and 8.25 |
| `api-final` and `contracts-final` | Both type checks on the frozen source | 49.92 and 8.23 |
| `t2-format`, `red3-format`, `t3-format` and `fix-peer` | Biome write passes | 0.33, 0.19, 0.42 and 0.22 |
| `lint` | Biome on all 18 paths | 0.29 |

## Commands

From the repository root, the local admission helpers serialized database and compiler work. The tracer gate repeated the first three unfiltered commands before the six-source case. Red runs used the follow test file alone with `-t` and, in order, `a Viewer receives one waiting`, `six authorized sources` and `unfollow or access loss|rechecks muted|suppresses stale`. The final focused run used that full file. The first full delayed run and its successful rerun used the same three files. These commands reproduce the remaining selections.

```sh
W=apps/api/src/modules/work-session
N=apps/api/src/modules/notice
C=packages/contracts/src
F="$W/follow-notices.int.test.ts"
S=apps/api/src/workzone.int.test.ts
L=apps/local-runtime/src
dbgroup() { pnpm exec vitest run --project integration --maxWorkers 1 "$@"; }
pnpm exec vitest run --project unit "$C/notices.test.ts"
dbgroup packages/db/src/{skills-schema,bootstrap-schema}.int.test.ts
dbgroup "$F" "$N/producers.int.test.ts"
dbgroup "$S"
pnpm exec vitest run --project unit "$L/daemon.test.ts"
dbgroup "$F" "$W/lifecycle.int.test.ts"
dbgroup "$S" "$W"/{follow,approval-authority}.int.test.ts
pnpm exec vitest run --project unit "$L/daemon.test.ts"
dbgroup "$F" "$N"/{digest,notices}.int.test.ts
dbgroup "$S" "$W"/{start,lifecycle,follow}.int.test.ts
dbgroup "$W"/{access,backstop,viewer-fields}.int.test.ts apps/api/src/realtime-reauth.int.test.ts
dbgroup apps/api/src/realtime-presence.int.test.ts "$W"/{delivery-batching,mcp-replay,folder-reconnect}.int.test.ts
dbgroup "$N"/{native-delivery,snooze,producers}.int.test.ts
dbgroup packages/db/src/{skills-schema,bootstrap-schema}.int.test.ts apps/api/src/schema-guard.int.test.ts
pnpm exec vitest run --project unit "$L/daemon.test.ts" "$C"/{notices,work-session,work-steer}.test.ts "$L/git.test.ts"
pnpm exec vitest run --project web apps/web/lib/use-live-session.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/agent/notices/{snooze,notices-page,notice-toasts}.test.tsx apps/web/components/notifications/os-notifier.test.tsx apps/web/lib/notice-scratch-link.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
```

Formatting used `pnpm exec biome check --write` on each affected group and `pnpm exec biome check` on the 18 frontmatter paths. Biome retained one existing informational template-literal suggestion in `native-delivery.ts`.

## Deviations and corrections

- **Rule 2** The approved seven extra paths preserve the public module boundary and close the producer and delayed delivery paths. The Work Session approval producer shares the recipient merge, and transcript replay handles the server-only comment registered in the realtime contract. The notices contract exposes the authorized occurrence. The notice jobs and native delivery modules share the visibility check. The notice index exports the existing worker entry points for synthetic integration coverage. The due snooze event is persisted in the owner transaction, with the same private frame and job payload.
- **Rule 3** The first full `stale` run passed 53 and failed 3 in 67.26 s. New session setup waited on the original signed connection after the disconnect test replaced it. The fixture now consumes the start command on the active peer. Both the focused and complete reruns passed. The early formatting differences were resolved by Biome before final validation.

## Source identity

The private projection includes the 10-21 prerequisites. All 18 listed paths changed. The source digest hashes each sorted relative path, a zero byte, the file bytes and another zero byte. It excludes this summary. The actual token figure rounds the unified source diff character count divided by four upward.

- Tracer SHA-256 `3f590434d2849e3da0b7c29704202a7ffe45914d292e53c4761e192cfaefd051`
- Six-source slice SHA-256 `a897b8703531bb9a9a94fb034cce7cb89a5478b7b69a639a435c25a5093e6f63`
- Final source SHA-256 `a2b163c64883bf7283cf6e45dc984570eb5d792b9ba714e100fe108b1e3ac56c`
- Per-file manifest SHA-256 `b3d0354f7ebced08068295cfe4033df73ef9d22494d076afbddb26f1c471f6d3`
- Private check index SHA-256 `5920874553041db82988b4dfb6c9800fe0d5b4316846e77e1b9f44cb0bb97daa`

## Remaining checks

All integration evidence uses synthetic accounts, a signed test peer and disposable PostgreSQL and Redis. The mobile send ran through a fixture callback. The tests checked the private frame and subsequent authenticated read separately. Desktop notification implementation remains in Phase 11. Browser acceptance, packaged clients, physical devices, external providers and CI are outside this evidence. No Git metadata is present in this projection. The coordinator handles integration, global planning state and `pnpm verify` on the exact combined source before committing. Follow-up client work and phase-level acceptance remain open.

## Self-Check: PASSED

Verified all 18 sources and the 34 private check receipts against their logs. The new empty arrays hold candidates and parked sessions or represent explicit test inputs. No implementation placeholder remains.
