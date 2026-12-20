---
phase: 10-worksession-core
plan: "17"
status: complete
subsystem: work-zone
tags: [git, device-link, work-session, changes, viewer]
requires:
  - phase: 10-16
    provides: Session recovery and negotiated device generation
provides:
  - Viewer-specific, bounded changes from a live working tree
  - Neutral public history and prompt removal of stale change details
completed: 2026-12-16
---

# 10-17 · Working tree changes

## Behaviour and limits

1. Check session read access and the explicit diff permission before requesting work, at dispatch and again when accepting the answer. Bind the request to the project, session, viewer and current device connection. A caller who loses access gets no Git fields. A replacement socket cannot answer for the previous one.
2. Compare the current tree with the revision captured at admission. Inspect all status rows for dirty state and unresolved conflicts, including rows outside the display limit. The device handles missing Git explicitly. Validate both path operands, including quoted UTF-8 paths. Suppress the whole patch if any header is unsafe. Apply item and encoded-byte limits to the device frame and the API result.
3. Live and replayed public events signal a change without carrying its details. The internal observation contains at most 50 paths and its sequence. Only current viewers can retrieve the summary. The agent reader also rechecks the sponsor and bot. On permission changes the web client cancels old reads, removes stale branch, counts and patch content, and coalesces repeated role updates. The editable session stays usable. A newly authorized reader must fetch a fresh result.

## Regression evidence

- The first checks exposed access based on reading alone (`t1-red`, 4 failures). `t1-first` (16), `t1-authorized` (2) and `t1-previous` (1) also exposed inherited grant and reconnection assumptions. Tests now distinguish a withdrawn device from a replaced connection and wait for recovery on the negotiated socket.
- `t2-unit-red` (6 failed, 300 outside the focused name filter), `t2-pg-red` (1), `r17BytesRed` (2) and `r17GTest` (1) cover incomplete Git state, byte limits, contradictory replies and explicit Git availability.
- `r17HistoryRed` (4), `r17GateRed` (2) and `r17AdjacentRed` (4) exposed replayed detail, implicit access and fixtures missing an active turn or explicit grant. `r17LossRed` (4) and `r17RolesRed` (1) exercise stale views and repeated permission changes. The burst of eight updates now results in one detail refresh.
- `r17WebFull` passed 966 of 967. The first-message check now requires the operation identifier used for retry deduplication as well as the original text and both ordered attachments.

## Local verification

The final selections had no skips. The database groups overlap and must be read independently. The runs used one worker and disposable OrbStack services where required.

| Receipt | Files | Passed | Duration |
| --- | ---: | ---: | ---: |
| r17RuntimeFinal | 5 | 357/357 | 99.61 s |
| r17WebFinal | 50 | 994/994 | 36.94 s |
| r17TracerGreen | 3 | 40/40 | 39.11 s |
| r17HistoryFull | 6 | 69/69 | 65.86 s |
| r17AdjacentFinal | 6 | 79/79 | 108.92 s |

```bash
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/{git,diff-frame,daemon}.test.ts packages/contracts/src/{device-link,work-session}.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone apps/web/lib/{use-live-session,workzone-queries,use-work-live,new-session-start}.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/diff-access.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/checkout-admission.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{diff-access,viewer-fields,checkout-diff,lifecycle,thinking}.int.test.ts apps/api/src/modules/agent-channel/work-session-read.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{settings,readers,permission-templates,session-tools,images-dispatch}.int.test.ts apps/api/src/work-session-sentinel.int.test.ts
for project in apps/api apps/web apps/local-runtime packages/contracts
do
  pnpm exec tsc --noEmit -p "$project/tsconfig.json"
done
```

All four typechecks passed. `pnpm exec biome check` on the 31 paths below passed without edits.

## Source and receipt identity

- Tested path and byte digest, SHA-256 `a4c64292903476689f2d41c4e88bf74950683560e02c5d7ff58fd47d48b5f081`
- Sorted source manifest, SHA-256 `2a2a3cff021ad807abc278ba072ea4b20a4794fd0ee89738ac400cbd4bcc9f86`
- Local exit codes, counts, timings and log hashes, SHA-256 `725d60994d2ed33a5d51ccbcc3a2f3cc77fe2b65dc88ff0d5b736b3c2485381e`
- Combined source preflight after reconciling daemon recovery and its tests, SHA-256 `e2785526931881e59e24cd8b583d103d2068ddedd8fdcd0039627dddc3fdba7c`

## Changed paths

- `apps/api/src/modules/agent-channel/work-session-read.int.test.ts`
- `apps/api/src/modules/device/hub.ts`
- `apps/api/src/modules/work-session/bot-read.ts`
- `apps/api/src/modules/work-session/checkout-diff.int.test.ts`
- `apps/api/src/modules/work-session/diff-access.int.test.ts`
- `apps/api/src/modules/work-session/index.ts`
- `apps/api/src/modules/work-session/permission-templates.int.test.ts`
- `apps/api/src/modules/work-session/routes.ts`
- `apps/api/src/modules/work-session/service.ts`
- `apps/api/src/modules/work-session/settings.int.test.ts`
- `apps/api/src/modules/work-session/viewer-fields.ts`
- `apps/api/src/work-session-sentinel.int.test.ts`
- `apps/local-runtime/src/daemon.test.ts`
- `apps/local-runtime/src/daemon.ts`
- `apps/local-runtime/src/diff-frame.test.ts`
- `apps/local-runtime/src/diff-frame.ts`
- `apps/local-runtime/src/git.test.ts`
- `apps/local-runtime/src/git.ts`
- `apps/web/components/work-zone/changes-panel.test.tsx`
- `apps/web/components/work-zone/changes-panel.tsx`
- `apps/web/components/work-zone/new-session/surfaces.test.tsx`
- `apps/web/components/work-zone/session-view.tsx`
- `apps/web/lib/use-live-session.test.ts`
- `apps/web/lib/use-live-session.ts`
- `apps/web/lib/use-work-live.test.ts`
- `apps/web/lib/use-work-live.ts`
- `apps/web/lib/workzone-queries.test.ts`
- `apps/web/lib/workzone-queries.ts`
- `packages/contracts/src/device-link.test.ts`
- `packages/contracts/src/device-link.ts`
- `packages/contracts/src/work-session.ts`

## Remaining checks

Replay the desktop and responsive browser journeys on the combined build. Keep device sleep and installed native acceptance separate from these local results. Run `pnpm verify` on the exact integrated tree before any commit.
