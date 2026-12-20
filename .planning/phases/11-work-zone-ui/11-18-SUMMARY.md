---
phase: 11-work-zone-ui
plan: "18"
status: complete
subsystem: work-zone
tags: [work-zone, file-mentions, composer, queue, accessibility]
requires:
  - phase: 11-17
    provides: "Single current lookup and exact signed checkout selection"
provides:
  - "Authorized @file selection in the session composer"
  - "Versioned, read-only reference and image metadata on both queue surfaces"
affects: [11-19, work-session, work-zone-queue]
tech-stack:
  added: []
  patterns: [Caret-aware selection, explicit send gestures, versioned author projection]
key-files:
  created:
    - apps/web/components/work-zone/file-mentions.test.ts
    - apps/web/components/work-zone/file-mentions.ts
    - e2e/tests/work-zone-mentions.spec.ts
  modified:
    - apps/web/components/work-zone/composer.tsx
    - apps/web/components/work-zone/queue-panel.test.tsx
    - apps/web/components/work-zone/queue-panel.tsx
    - apps/web/components/work-zone/queued-bubbles.test.tsx
    - apps/web/components/work-zone/queued-bubbles.tsx
    - apps/web/components/work-zone/steer.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/support/work-zone-device.test.ts
    - e2e/support/work-zone-device.ts
key-decisions:
  - "Keep file handles and displayed paths separate from editable text and learning input."
  - "Require another explicit send action if a selected reference loses authority."
requirements: [WZUI-08, WZUI-05]
requirements-completed: []
duration: 23min
completed: 2026-12-16
actuals:
  tokens: 27440
  tasks: 3
  commits: 0
---

# Phase 11 Plan 18 · Send a checked file mention and preserve it through queue edits

**The composer revalidates each selected file before sending. An expired or revoked selection leaves the draft available for a fresh action. Both queue views preserve ordered attachments during a body edit.**

## Behavior and trust boundaries

1. A caret-aware `@file` suggestion distinguishes intentional selection from ordinary typed text and email addresses. The chip holds an expiring signed handle separately from the editable prompt. The operation identity includes ordered handles and checkout generation. Both exact lookup and the final mutation guard check current authority before submission.
2. Composition, suggestion gestures, file uploads, pasted images, dictation, queue, slash and steer use their own permission checks. The composer consumes only handled suggestion gestures. Changed checkout, revoked access, disconnect, expiry, removal and unmount retire delayed checks. A stale selection cannot silently send plain text. A person can send the remaining text with a new gesture.
3. Inline queued prompts and the queue panel use the same versioned, author-only metadata and image thumbnails. File labels remain read-only and disappear at expiry. Body-only edits and conflict retries preserve ordered images and references.

The ten planned files use two additional signed device fixture paths. The opt-in fixture records a keyed digest of the validated prompt on the active checkout. It neither fetches file contents nor starts a local adapter.

## Test-first evidence and deviations

- The operation identity check failed 1/114 in 3.581s and the selector initially failed collection with 113 other tests passing. The signed fixture failed one of two selected cases in 5.078s and passed both in 5.660s. Each focused run filtered 36 unrelated cases. The full suite passed 38/38 in 5.703s.
- The missing final mutation check failed 1/118 in 3.768s. After guarding the current viewer and checkout, the selection passed 118/118 in 3.994s and 3.169s. The application-role database reference suite passed 26/26 in 58.571s and 61.551s.
- Action handling failed 4/67 in 2.556s and passed 67/67 in 2.591s after separating permissions. Draft lifetime checks failed 7/74 in 2.732s and passed 74/74 in 1.990s after adding cancellation. The missing queue projection failed 3/40 in 4.069s. Shared metadata restored 40/40 in 4.152s.

| Final selection | Passed | Seconds |
| --- | ---: | ---: |
| Mentions and mutation checks | 129/129 | 2.797 |
| Mentions, steer and image permissions | 74/74 | 2.154 |
| Queue panel, inline prompts and images | 40/40 | 4.418 |
| Fourteen affected web suites | 418/418 | 10.343 |
| First draft and new session | 80/80 | 3.385 |
| Image dispatch, prompt files and references with the application role | 45/45 | 87.359 |

These selections overlap. No final required case was skipped. Web types passed in 7.897s and E2E types in 4.400s. An intermediate formatting pass failed. The final Biome pass checked all twelve paths in 2.443s with two existing style suggestions in the device test.

## Signed browser profiles

- Run 206 exercised the seven-file first-task snapshot. It passed 3/3 including setup, with 227 assertions in 32.368s.
- Run 207 used the final combined source graph. It passed 9/9 including setup, with 879 assertions in 132.762s. All eight application cases were mentions tests, four per viewport. Both profiles had zero retries or skips and zero exit statuses for relay, browser and teardown.
- The three desktop and mobile collections found 8, 12 and 16 cases excluding setup. The union contains twenty cases across the two widths. Each width lists four mentions, three image, one queue, one slash and one steer case. The additional image, queue, slash and steer browser cases have collection evidence only in this record.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/file-mentions.test.ts apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/prompt-references.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/work-zone-device.test.ts -t 'holds one signed file response'
pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/work-zone-device.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/file-mentions.test.ts apps/web/components/work-zone/steer.test.ts apps/web/components/work-zone/image-gate.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/queued-bubbles.test.tsx apps/web/components/work-zone/image-gate.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/new-session-start.test.ts apps/web/components/work-zone/new-session-dialog.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/file-mentions.test.ts apps/web/lib/workzone-queries.test.ts apps/web/components/work-zone/steer.test.ts apps/web/components/work-zone/image-gate.test.ts apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/queued-bubbles.test.tsx apps/web/components/work-zone/work-memory.test.tsx apps/web/lib/use-work-live.test.ts apps/web/lib/work-session-files.test.ts apps/web/lib/use-live-session.test.ts apps/web/components/work-zone/files-panel.test.tsx apps/web/components/work-zone/session-view.test.ts apps/web/lib/growth-input.test.ts apps/web/lib/dictation.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/images-dispatch.int.test.ts apps/api/src/modules/work-session/prompt-files.int.test.ts apps/api/src/modules/work-session/prompt-references.int.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/composer.tsx apps/web/components/work-zone/file-mentions.test.ts apps/web/components/work-zone/file-mentions.ts apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/queue-panel.tsx apps/web/components/work-zone/queued-bubbles.test.tsx apps/web/components/work-zone/queued-bubbles.tsx apps/web/components/work-zone/steer.ts apps/web/lib/workzone-queries.ts e2e/support/work-zone-device.test.ts e2e/support/work-zone-device.ts e2e/tests/work-zone-mentions.spec.ts
pnpm exec playwright test --config e2e/playwright.config.ts --list --no-deps --reporter=list e2e/tests/work-zone-mentions.spec.ts e2e/tests/work-zone-images.spec.ts e2e/tests/work-zone-queue.spec.ts e2e/tests/work-zone-steer.spec.ts e2e/tests/work-zone-slash.spec.ts --project=desktop --project=mobile
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-mentions.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 12 paths above are compared with the 11-18 preparation graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 109,757 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of preparation receipts from 20:55:19 to 21:18:44 UTC, including waits. Later coordinator checks fall outside that measure.

- Existing inputs SHA-256 `27e2484afa1e9ee7900d47ad11b9ccb40824655d7e20886ae5d5a8e8b150e5ad`
- Source SHA-256 `63f4d37ac2d37b21c0e23007472987ebdfe50dfc7302573db4040788d47327f5`
- Per-file manifest SHA-256 `8a38a2c293ea8fb488477285dada6f7ecc732bd4031a7a2434fc94642765d26d`
- Baseline graph SHA-256 `a31b4bc3d1da763b07a0b252f4925b708809e804262d20cc790a94569366897e`
- Combined source graph SHA-256 `c5d7063c079d368ba5e2e2bce787ca1c0c5e28533b38bbc5064383b39500a201`
- Preparation check index SHA-256 `0bf82c59f65c01b85d03030ca54714e6b1bae44c99d18f566ce97643431e74eb`
- Preparation receipt manifest SHA-256 `dc1a1cebf8747af93669cba8547597593fe746ada9d49d372da3e2ea80d31046`
- Run 206 source graph SHA-256 `80d42375416bf2b46eb0537da836d57ec6d7f5e078361234714df5c01203406a`
- Run 206 numeric receipt SHA-256 `0c12ecedc676d9f9a4d153bcba9beecd0365aff7b07103309904d6bce3a78ccc`
- Run 207 numeric receipt SHA-256 `089d82dd8d9e9e171780ad825797dc017132e016fa195bb1255003e26f41b5c1`

## Remaining checks

The additional browser groups need separate execution evidence on the combined version. Real adapters, physical devices and independent visual review remain outside these synthetic profiles. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 12 source hashes and the aggregate against the combined source graph. Matched 48 preparation commands and numeric outcomes, verified 103 receipt entries and checked both signed browser results against their respective inputs and build identities.
