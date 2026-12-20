---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "26"
status: in_progress
subsystem: web
tags: [work-zone, chat, consent, web]
requires:
  - phase: "12-25"
    provides: "Source-bound launch actions and the authenticated card reader"
provides:
  - "A shared launch dialog that keeps the selected source and root"
  - "An explicit review of the people, device, rights and proposed AI text before creation"
affects: [12-29, 12-30, 12-32, 12-34]
tech-stack:
  added: []
  patterns: [review before create, explicit confirmation, idempotent admission]
key-files:
  created:
    - apps/web/components/work-zone/chat-launch.test.tsx
    - apps/web/components/work-zone/chat-launch.tsx
    - apps/web/lib/work-admission.test.ts
    - apps/web/lib/work-launch.test.ts
    - apps/web/lib/work-launch.ts
  modified:
    - apps/web/components/ai-chat/ai-chat-header.tsx
    - apps/web/components/chat/channel-view.tsx
    - apps/web/components/chat/thread-panel.tsx
    - apps/web/components/work-zone/new-session-dialog.tsx
    - apps/web/lib/work-admission.ts
key-decisions:
  - "Keep the source bound to the active conversation or thread root. Invalidate a reassigned project before review."
  - "Submit only the operation and its reviewed origin after confirmation. Require a new review when proposed AI text changes."
requirements: [ART-04, ART-05]
requirements-completed: []
duration: 20min
completed: 2026-12-17
actuals:
  tasks: 2
  commits: 0
---

# Phase 12 Plan 26 · Review a Work Zone launch from a channel, thread or AI chat

**A member can choose Create Work Zone from the current conversation, see who will have access and confirm the exact reviewed request.**

## From selection to consent

Channel and Thread options preserve the selected source. A deleted, failed or unrelated root cannot start a thread launch. The shared project and device picker requires a current online host, folder, signed-in runtime, supported model and mode. The AI chat menu uses the same review flow. The caller can inspect the proposed text, omissions and attribution before deciding.

The client checks the returned review against the selected inputs. Editing the summary requests a new review bound to the previous review. Creation uses the existing admission path, with no additional prompt or attachment. Only the opaque operation reference survives an interrupted confirmation. Retrying a confirmed request keeps its original identity. A changed source or reassigned project invalidates the choice.

## Local verification

- Six failures in the initial 92 checks preceded the launch UI. All 92 passed after implementation. A separate test then reproduced the stale-target case. The first plan group passed 59/59 twice after that correction.
- The initial review run failed 26 of 33 checks. After the review implementation, the larger group passed 83/83. Three additional controls exposed stale selections and retry handling. The next combined run passed 121/121.
- On the sealed sources the two plan groups passed 64/64 and 88/88. They overlap. Admission passed 36/36. Nine additional session files passed 253 checks and eight rendering files passed 247. The scoped web typecheck and Biome passed. The later combined graph also passed web, API, E2E and desktop typechecks.

## Reproduction commands

Run from the repository root with the pinned toolchain and disposable local services. Run one integration group at a time.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/chat-launch.test.tsx apps/web/components/work-zone/new-session-dialog.test.ts apps/web/components/chat/thread-panel.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/work-launch.test.ts apps/web/components/work-zone/chat-launch.test.tsx apps/web/components/work-zone/new-session-dialog.test.ts
```

## Source identity

- Local source SHA-256 `4b4a571f958291e356ee494d9f7a0d24f238083f75a6cce5b2e3905bb8edec4d`
- File manifest SHA-256 `db678d03d9c714b68f47f7da187ac09b31f77247ca3d46eae8bef0ab075e244f`
- Input graph SHA-256 `0ff1d23d28f4f6e20589fa5ffacea49bcad22e83c507fae8aea2a53b48b1cf46`
- First task SHA-256 `6e86447709f053f69a7ab1dd95e8ef382fc6de5a44e9d20779d8cbfa2d393fb9`
- Local verification record SHA-256 `53a5b9f4f5613a824d535050f49841ad56a4caa0f2ad6311bd731770402a493c`
- Combined typecheck graph SHA-256 `698543652d7829b0590dd69a65d0ca49c0370201506c21a81550f898613c7adf`

## Remaining checks

This selection tested rendered structure and ordering. Keyboard operation, focus return, screen reader announcements and the consent wording still require the two-layout review. Plans 12-32 and 12-34 exercise the live journey.

## Self-Check: PARTIAL

All 10 source files match the local manifest and its aggregate digest. No commit or external CI run was made.
