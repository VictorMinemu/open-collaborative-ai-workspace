---
phase: 10-worksession-core
plan: "20"
status: complete
subsystem: work-zone
tags: [transcript, realtime, replay, web, desktop]
requires:
  - phase: 10-19
    provides: Committed prefixes, bounded terminal frames and authorized historical events
provides:
  - Reconstruction of committed answers and interrupted prefixes across a replay gap
  - A deterministic signed two-reader test with a real lost response and read withdrawal
affects: [10-21, 10-24, 11-01]
tech-stack:
  added: []
  patterns: [UTF-8 byte offsets, viewer-scoped detail reads, per-mutation cancellation]
key-files:
  created:
    - apps/web/lib/live-answers.ts
    - e2e/tests/work-zone-replay.spec.ts
    - packages/contracts/src/desktop-operations.test.ts
  modified:
    - apps/api/src/modules/work-session/checkpoint.int.test.ts
    - apps/web/components/work-zone/event-stream.test.ts
    - apps/web/components/work-zone/event-stream.tsx
    - apps/web/lib/use-live-session.test.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/support/screenshots.ts
    - e2e/support/work-zone-device.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/realtime-client/src/client.test.ts
    - packages/realtime-client/src/client.ts
key-decisions:
  - Advance a truncated Work Zone subscription only from a replacement server read.
  - Keep committed answer text separate from provisional bytes and retire a finalized attempt.
  - Bind cancellation to an individual send while preserving the original prompt operation.
requirements: [WZ-09, WZ-13]
requirements-completed: []
duration: 25min
completed: 2026-12-16
actuals:
  tokens: 20226
  tasks: 2
  commits: 0
---

# Phase 10 Plan 20 · Reconnect to the same answer

Two authorized readers can reopen a committed answer after the event window advances. A final replaces the partial row once. An interrupted prefix keeps its label. A withdrawn reader loses transient output.

## Behaviour

- The reducer scopes each answer to a session, attempt and message. It compares overlapping bytes, requests a fresh read on holes or conflicts and retains the final marker after its event leaves the detail window. The query follows strictly older checkpoint pages at one cutoff. A replacement read resets a provisional conflict even if the returned content is identical.
- A truncated Work Zone replay waits for a new cursor. Obsolete sockets cannot advance it. The view drops provisional output and live command data on disconnect. A permissions invalidation takes precedence over an older cached sequence. A denied subscription clears the read. Live terminal output needs the current grant, the matching command and attempt, valid offsets and a shared 64 KiB budget. The current reasoning policy remains in place.
- A local signed peer waits for explicit file barriers. The browser drops one accepted response, retries the original operation, disconnects one of two readers and advances beyond 1,500 events. The test checks the committed positions, visible answers, reloads, one receipt, one execution and interruption. It also withdraws read access during a disconnect. Private fixtures disable screenshots, video and tracing.

## Test-first evidence

Elapsed times include local lock waits. Filtered cases were outside a named red run. All full-file passing runs below had zero skips. Counts overlap.

| Check | Before | After |
| --- | --- | --- |
| Web tracer | `tracer-web-red` failed 6 and passed 41 in 6.76 s. A first rerun rejected a detail behind the required queue cut. | `tracer-web-green2` and `tracer-web-gate` passed 47 each in 5.40 and 4.40 s before expansion. The final tracer passed 50 in 3.85 s. |
| Realtime tracer | `tracer-client-red` failed 2 and passed 29 in 1.74 s. | 31 passed in 2.17 s, again in 1.40 s at the gate and in 1.65 s on the final source. |
| Desktop read | `desktop-cursor-red` failed 1 in 1.61 s. | 1 passed in 1.26 s. Only the strict detail cursor was added. |
| Signed integration | `t2-red` failed 1 with 6 filtered in 95.08 s. The viewer field omitted the terminal permission. | `t2-green` passed all 7 in 65.24 s with the exact 10-21 permission field temporarily present. The local route was then restored byte for byte. |
| Repeated intent | `t2-retry-gc-red` failed 1 with 86 filtered in 3.85 s. Removing the failed mutation cancelled the active retry. | 87 passed in 4.89 s including logout and read removal. |
| Cursor and invalidation | The first probe failed 2. Reading the actual cached reference in `t2-cursor-cache-red` reproduced all 3 failures with 47 filtered in 9.09 s. | 240 passed in 14.49 s, then 240 in 8.21 s after final formatting. |
| Browser | Early trials exposed the retry lifecycle. With one interception only, r134 failed at the retry in both widths. | Coordinator run r135 passed 5 of 5 including setup, two cases at both widths and 347 assertions in 141.110 s. This run predates the last three reducer corrections. |

## Local verification

These commands describe the checked source groups on graph-1019. The existing PostgreSQL and compiler admission locks serialized the relevant commands. The coordinator used the isolated browser runner.

```sh
W=apps/api/src/modules/work-session
L=apps/local-runtime/src
C=packages/contracts/src
pnpm exec vitest run --project web apps/web/lib/use-live-session.test.ts apps/web/components/work-zone/event-stream.test.ts
pnpm exec vitest run --project unit packages/realtime-client/src/client.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/{use-live-session,workzone-queries,use-work-live}.test.ts apps/web/components/work-zone/{event-stream,timeline-model,session-view}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 "$W"/checkpoint.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/{realtime-presence,workzone}.int.test.ts "$W"/{delivery-batching,mcp-replay,folder-reconnect}.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$L"/daemon.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 "$C"/{work-session,work-steer,desktop-operations}.test.ts "$L"/git.test.ts packages/realtime-client/src/client.test.ts apps/desktop/src/main/workspace-transport.test.ts e2e/support/{screenshots,work-zone-device}.test.ts
bash scripts/e2e-isolated.sh e2e/tests/work-zone-replay.spec.ts
```

| Receipt | Result | Seconds |
| --- | --- | --- |
| `t1-wz` and `t2-group-r` | 26 passed, then 42 including the Work Zone repeat | 32.75, 175.13 |
| `t1-daemon` and `t2-daemon` | 267 passed each | 108.41, 106.42 |
| `t2-group-u` | 217 passed in 8 files | 23.00 |
| `t2-final-biome` | `pnpm exec biome check` passed on the 15 listed sources | 0.30 |
| Compiler | `pnpm exec tsc --noEmit -p <package>/tsconfig.json` passed for the realtime client, contracts, API, web and E2E | 2.79, 5.00, 84.45, 15.63, 10.95 |

## Deviations and corrections

- **Rule 1** The browser revealed that retrying the same operation could be aborted by cache cleanup. Each active mutation now has its own cancellation target. The request still uses the same intent. A partial cached row in a caller test also required guarding missing event data. The caller run went from 1 failed and 216 passed in 12.04 s to 236 passed in 12.61 s after including the full caller set.
- **Rule 2** The approved additional sources cover the replay helper, detail pagination, query and rendering tests, the private capture exclusion and the strict desktop cursor. The 10-21 permission field belongs to the joined graph. Its temporary test hunk is excluded. The restored route SHA-256 is `97cf63260234f991d1575123352d24d2b922de5ec536de61e91033115a8c3ac5`.
- **Rule 3** The initial browser type check needed the fixture actor type. The terminal region needed an accessible label. Both checks passed after correction.

## Source identity

The digest covers each sorted relative path, a zero byte, its contents and a zero byte. It excludes this summary. The estimate uses unified source diff characters divided by four and rounded up.

- Final source SHA-256 `e8af50ba06342139a0c7d426d50f9d05ba6c93d92725ce4e7da0d077261d019e`
- Per-file manifest SHA-256 `e89959a31b7488eb92922843682e8387989d1dd5209e0bbc798aff08a807735e`
- Private index of 45 receipts SHA-256 `5a09d717d0e2af3e6b3a9ad7a8229017e2473b731e0d87c4f30678682b7601fe`
- Browser r135 input SHA-256 `2b18aef3f686c99e3334d13bcadce074e52b7a4750d42b47a07b4e2df002cfa7`

## Remaining checks

The coordinator owns the joined 10-21 grant, start regression, browser repeat on the final graph, `pnpm verify` before committing, planning state and commits. This isolated projection has no Git metadata. Native acceptance, packaged devices, external CI and live providers remain outside this evidence.

The explicit sign-out path clears the client cache. An exploratory 11-01 observer test retained cached detail when only the identity query was removed or a different login replaced it. Both synthetic cases failed in 1.60 s with 87 filtered. The coordinator assigned broader viewer identity and handoff invalidation to 11-01. Its private reproduction is separate from the 10-20 sources.

## Self-Check: PASSED

Verified all 15 files, their aggregate digest, the restored route and all 45 receipt checksums. The new data structures hold live or committed output and contain no implementation placeholders.
