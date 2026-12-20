---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "29"
subsystem: web
status: in_progress
tags: [chat, work-zone, artifacts, realtime, access]
requires:
  - phase: 12-26
    provides: Reviewed chat launch
  - phase: 12-27
    provides: Session file grants and protected reads
  - phase: 12-28
    provides: Original AI chat result projection
provides:
  - Checked launch Open and session Follow
  - Confirmed channel, thread and originating AI result posts
  - Scope-bound artifact reads and immediate cache invalidation
affects: [12-30, 12-31]
requirements: [ART-02, ART-04, ART-05, ART-06]
tech-stack:
  added: []
  patterns: [current source checks, query cancellation, scoped confirmation]
key-files:
  created:
    - apps/web/lib/work-card-loss.test.ts
  modified:
    - apps/web/components/ai-chat/ai-message.tsx
    - apps/web/components/chat/agent-card.tsx
    - apps/web/components/chat/message-list.tsx
    - apps/web/components/chat/work-session-card.test.tsx
    - apps/web/components/chat/work-session-card.tsx
    - apps/web/components/work-zone/artifact-list.test.tsx
    - apps/web/components/work-zone/artifact-list.tsx
    - apps/web/components/work-zone/files-panel.tsx
    - apps/web/lib/card-queries.ts
    - apps/web/lib/realtime.tsx
    - apps/web/lib/session-artifacts.test.ts
    - apps/web/lib/session-artifacts.ts
key-decisions:
  - The system message identifies the source. Every launch and result uses the viewer's current reads.
  - The original AI destination is selected through a server-issued option. The request has no caller-selected AI chat ID.
  - The installed client delegates protected bytes to the checked desktop operation.
duration: 24min
updated: 2026-12-17
requirements-completed: []
actuals:
  tokens: 25264
  tasks: 3
  commits: 0
---

# Phase 12 Plan 29 — Live Work Zone cards and result posting

The web client verifies each launch against its channel, thread or AI chat before exposing actions. It posts an explicitly reviewed artifact revision and checks the current source and file permissions separately on every preview and download.

## Revision and scope

The private projection began at `7c18af89e33f1554273d541225fdecd373d4eaea` with the 7,217 joined inputs in `graph-1229b`, SHA-256 `879e11e3e05dc7e65c803783e4c04b122fe87b8ce65859fca85b086fd3da0539`. The six-file launch tracer was frozen at `5de13446f0cda52f21ccba6a8a6c97f46cbe4e2bb03a2915b858c676123c5bc3`. The eleven-file posting stage was frozen at `be5ec80576ee1d3090ae075edb6e89fae8158bf75859eaa7266b3af189e7da05`. All thirteen final paths match `c7f0034142d8a2a7597b987f7c0cb0898a7797f23a80aa15c7194eb9d50f3824`. The unified diffs totaled 101,053 characters with 2,286 added and 42 removed lines. Execution started at 16:10:52 UTC. The evidence bundle closed at 16:34:50 UTC.

## Work completed

1. A bound system notice uses a viewer-specific query and a checked navigation button. Open sends the exact origin receipt. Follow and Unfollow mutate the session and refresh both session detail and card. Bot controls retain their distinct behavior.
2. Session files offers channel and optional thread selection from joined, postable text channels. Only the active publisher sees the server-projected AI return option. Cancel, a changed target or revision, and a lost grant invalidate an earlier confirmation. The same unanswered operation is available for an explicitly reviewed retry in that view. Result actions check current message, root, artifact and grant. Plain text appears in a separate dialog. Downloads use a short-lived object URL on web and a checked operation in the installed client.
3. The client removes previous projections synchronously on source, file, session and login changes. A neutral insertion triggers its authorized read after the ordinary cache write. Marker-only updates bypass listeners that require a complete message. Reconnect, suspended reads, duplicate delivery and a changed viewer cannot restore stale actions.

## Test-first evidence

| Case | Initial observation | Wall time |
| --- | --- | ---: |
| Launch | An unverified card exposed the session URL. One failure and 11 passes. | 3.676 s |
| Posting | The eligible publisher had no Post result button. One failure and 4 passes. | 1.311 s |
| Installed read | The web transport rejected the installed scheme before delegation. One failure and 27 passes. | 1.175 s |
| Result | The fresh AI projection could not resolve a result. One failure and 19 passes. | 3.031 s |
| Access | Private fields survived a loss event. One failure. | 1.768 s |
| Insertion | A later ordinary cache write consumed a scheduled invalidation. One failure and 10 passes. | 1.574 s |
| Bot boundary | A user launch could reach generic Follow. One failure and 12 passes. | 1.722 s |

## Verification

The exact plan selections ran with a single web worker. Wall times include process startup. Test sets overlap.

| Selection | Passed | Wall time |
| --- | ---: | ---: |
| Launch tracer before expansion | 148/148 twice | 4.488 s and 4.549 s |
| Protected read helper including installed transport | 28/28 | 1.238 s |
| Publisher confirmation and revocation | 10/10 | 1.672 s |
| Result stage | 161/161 | 4.919 s |
| Final launch selection | 153/153 | 5.530 s |
| Final result selection | 162/162 | 5.225 s |
| Final access selection | 40/40 | 4.774 s |
| Final adjacent suite including all three selections | 450/450 in 17 files | 15.655 s |
| Web TypeScript | passed | 1.601 s |
| Biome on 13 owned paths | passed | 0.215 s |

```sh
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/chat/work-session-card.test.tsx apps/web/components/chat/agent-card.test.tsx apps/web/components/chat/thread-panel.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/chat/work-session-card.test.tsx apps/web/components/work-zone/artifact-list.test.tsx apps/web/components/chat/agent-card.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/work-card-loss.test.ts apps/web/components/chat/work-session-card.test.tsx apps/web/lib/chat-access-loss.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/ai-chat-stream.test.ts apps/web/lib/chat-queries.test.ts apps/web/lib/workzone-queries.test.ts apps/web/lib/realtime-bootstrap.test.tsx apps/web/lib/use-work-live.test.ts apps/web/lib/use-live-session.test.ts apps/web/lib/session-artifacts.test.ts apps/web/lib/agent-cards.test.ts apps/web/components/ai-chat/ai-chat-view.test.tsx apps/web/components/work-zone/artifact-share.test.tsx apps/web/components/work-zone/files-panel.test.tsx apps/web/components/chat/agent-card.test.tsx apps/web/components/chat/thread-panel.test.tsx apps/web/components/work-zone/artifact-list.test.tsx apps/web/components/chat/work-session-card.test.tsx apps/web/lib/work-card-loss.test.ts apps/web/lib/chat-access-loss.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec biome check apps/web/components/chat/agent-card.tsx apps/web/components/chat/work-session-card.tsx apps/web/components/ai-chat/ai-message.tsx apps/web/lib/card-queries.ts apps/web/components/chat/work-session-card.test.tsx apps/web/components/work-zone/artifact-list.tsx apps/web/lib/session-artifacts.ts apps/web/lib/work-card-loss.test.ts apps/web/lib/realtime.tsx apps/web/lib/session-artifacts.test.ts apps/web/components/work-zone/artifact-list.test.tsx apps/web/components/chat/message-list.tsx apps/web/components/work-zone/files-panel.tsx
```

TypeScript used a private incremental info file and the shared admission lock. No tests were skipped. Biome reported four inherited useTemplate information messages. The initial hook dependency check and a busy-state test that counted both disabled attributes were corrected before the repeated tracer.

## Deviations

- The channel and thread renderer needed to pass the complete source message through `message-list.tsx`. The Files panel needed to pass the review callback through `files-panel.tsx`. Both are included in the thirteen verified paths.
- The installed protected-read branch and its test use the operation supplied by 12-30. The test replaces that operation with a controlled local response. The integration run moves this operation into `desktop/artifact-transfer.ts` to keep the page router out of the browser bundle.
- Tests in `artifact-list.test.tsx` and `session-artifacts.test.ts` cover the current revision, destination, grant, interrupted reply and desktop boundary.

## Remaining qualifications

The web checks used synthetic accounts, controlled HTTP replies, real query caches and static markup. They did not exercise a real browser, assistive technology, an installed desktop window, real services or devices. Confirm keyboard and screen-reader behavior at both widths, detached windows and cross-viewer live authorization after the join. The coordinator owns the integrated launch and access checks, whole-tree `pnpm verify`, commits and formal GSD state. No repository metadata or shared planning files changed during this preparation.

## Self-check

All thirteen source checksums and their preimages match the input graph and final manifest. Both intermediate source snapshots verified against their manifests. The final suite passed on the frozen files. No stubs or skipped tests were added.
