---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "25"
status: complete
subsystem: api
tags: [work-zone, chat, consent, notifications]
requires:
  - phase: "12-24"
    provides: "The committed launch bound to its reviewed source and reader set"
provides:
  - "Live card resolution for the current reader"
  - "Authenticated refresh, navigation and source-bound follow actions"
affects: [12-26, 12-28, 12-29, 12-30, 12-32]
tech-stack:
  added: []
  patterns: [per-viewer projection, versioned actions, event coalescing]
key-files:
  created:
    - apps/api/src/modules/work-session/launch-card-actions.int.test.ts
    - apps/api/src/modules/work-session/launch-card.int.test.ts
    - apps/api/src/modules/work-session/launch-card.ts
  modified:
    - apps/api/src/authz.int.test.ts
    - apps/api/src/modules/chat/work-cards.int.test.ts
    - apps/api/src/modules/chat/work-cards.ts
    - apps/api/src/modules/work-session/follow-notices.ts
    - apps/api/src/modules/work-session/follow.ts
    - apps/api/src/modules/work-session/index.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/testing-work-launch.ts
    - packages/contracts/src/chat.ts
    - packages/contracts/src/work-launch.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - "Resolve the source, root, destination and reviewed audience each time a card is read."
  - "Keep a direct follow independent of a later click on the card."
requirements: [ART-04, ART-05]
requirements-completed: []
duration: 31min
completed: 2026-12-17
actuals:
  tasks: 2
  commits: 0
---

# Phase 12 Plan 25 · Resolve each launch card for its reader and preserve the source of a follow

**An authorized reader can refresh a launch, open the exact session or choose to follow it. The card cannot expand either the reviewed audience or the reader's current rights.**

## What changes for the reader

The reader resolves the stored binding and current session from the original message. An unavailable source, a removed membership or an unreadable destination produces a neutral result. Shared events carry no protected display data. Repeated events for the same transaction coalesce and an unchanged projection keeps its version.

Refresh and Open use the authenticated origin routes. The caller supplies the current message, generation, version and revision for an action. The API obtains the navigation destination from the stored binding. Neither refresh nor Open subscribes the reader. Only a newly enabled subscription records that dependency. Losing the source withdraws that follow, including when the source later returns. An independent existing subscription keeps its own rules.

## Verification

- The initial projection failed all four checks. The next pass exposed two unapproved synthetic host sessions. Those fixtures now use an actual grant and activation. Two further tests exposed a status label that treated different turn outcomes as idle.
- The first group passed 38/38 twice. The finished implementation passed all 38 again in 50.83 seconds. The initial actions group passed six existing checks and failed eight at the missing refresh route. The completed four-file selection passed 33/33 in 55.95 seconds.
- Contracts passed 21/21. The launch, handoff and live access selections passed 113, 18 and 65 checks respectively. These groups overlap. Both scoped API typechecks and the final 14-file Biome check passed.
- The subsequent combined caller selection passed 52/52 with the live launch approvals in place. Its elapsed time included local admission to the shared database slot.

## Reproduction commands

Run from the repository root with the pinned toolchain and disposable local services. Run one integration group at a time.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/launch-card.int.test.ts apps/api/src/modules/chat/work-cards.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/launch-card-actions.int.test.ts apps/api/src/modules/work-session/follow.int.test.ts apps/api/src/modules/work-session/follow-notices.int.test.ts apps/api/src/authz.int.test.ts
```

## Source identity

- Local source SHA-256 `24ee8c77060b2b8bf548c55add5ab7e15224d32ce49b15b265cba9e239edbc06`
- File manifest SHA-256 `fc3979445af6364f1001c6c4051e1300ca590e7baf97e4c09b2335881ebba6e8`
- Input graph SHA-256 `7598749cf40a5fca13f5683e6b8b7d90f65946ca18af3a2d9ddc97d0fe4b11cf`
- First task SHA-256 `d36aa79438bf6f590c8ec6dac114b184a18795b794c7efce07e5868e1192be30`
- Check index SHA-256 `0eb539186a20c0b4c7cca139ead338825ee82d972aef2a9748cd20ffba08b86b`
- Command index SHA-256 `9d13ae1206a8665d1d408da2342ef057087dd8626a5f00897ccfd02758476920`
- Combined caller graph SHA-256 `fc7354e2c91e7476865cd57e81d3746cef842927ef1840d42807c81023c22908`

## Remaining checks

Plan 12-28 connects authenticated history to this reader. Browser and installed client actions, reconnect behavior and the end-to-end installation check have separate acceptance criteria.

## Self-Check: PASSED

All 15 source files match the local manifest and its aggregate digest. No commit or external CI run was made.
