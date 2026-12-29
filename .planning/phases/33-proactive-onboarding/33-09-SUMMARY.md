---
phase: 33-proactive-onboarding
plan: "09"
subsystem: web
status: complete
tags: [profile, memory, web, limits]
requires: ["33-01", "33-12"]
provides:
  - "PROFILE_LIMIT_KB exported from apps/web/lib/text-file-adapter.ts (MEMORY_LIMITS.profileBytes / 1024)"
  - "PROFILE_TOO_LARGE built from PROFILE_LIMIT_KB"
  - "Profile editor refuses a section heading typed twice before any request"
  - "Profile card size sentence from PROFILE_LIMIT_KB; ten sections from PROFILE_SECTIONS"
affects: [apps/web profile card, apps/web profile editor]
tech-stack:
  added: []
  patterns: ["Every limit sentence in the web derives from the contract constant (no literal KB figure)"]
key-files:
  created: []
  modified:
    - apps/web/lib/text-file-adapter.ts
    - apps/web/lib/text-file-adapter.test.ts
    - apps/web/components/chat/profile-edit-dialog.tsx
    - apps/web/components/chat/profile-card.tsx
    - apps/web/components/chat/profile-card.test.tsx
decisions:
  - "The profile editor refuses a known section heading that appears twice (inline: '“## Goals” appears more than once. Keep one heading per section and save again.'), so text the person types cannot take another section's place on the card; unknown `## ` headings and `###` lines still save as written."
metrics:
  duration: "~12 min"
  completed: 2026-12-28
actuals:
  tokens: 9000
  tasks: 2
  commits: 3
---

# Phase 33 Plan 09: Ten-section, 6 KB profile on the web Summary

The profile card shows the ten D-03 sections in order (older seven-section profiles still render), and the editor and card state and enforce 6 KB from `MEMORY_LIMITS.profileBytes` via an exported `PROFILE_LIMIT_KB`, with no kilobyte literal left in the web sources.

## Tasks

| Task | Name | Commit | Files |
| ---- | ---- | ------ | ----- |
| 1 | The editor's limit, near-full point and refusal follow MEMORY_LIMITS | df09f5e43 | text-file-adapter.ts, text-file-adapter.test.ts, profile-edit-dialog.tsx |
| 2 | The profile card renders ten sections and the derived limit sentence | 12ba2fed5 | profile-card.tsx, profile-card.test.tsx |

## TDD evidence

- **Task 1 RED:** 3 of 24 tests failed before the source change: the 6,145-byte and 3,073 "é" refusal still said "4 KB", the server `profile_too_large` mapping said "4 KB", and the duplicate-heading refusal did not exist. The `size` and `nearFull` checks ("2.1 KB of 6 KB", 5,529 false / 5,530 true) already passed because both derived from the constant, as the plan expected. GREEN: 24/24.
- **Task 2 RED:** 1 of 22 tests failed: the 6,500-byte refusal still read "over the 4 KB limit". The ten-section order case and the seven-section case already passed because the card maps `PROFILE_SECTIONS`, which plan 01 had reordered. The old "seven sections" test expected Goals last and was already failing against the new contract before this plan. GREEN: 22/22.
- Final: `vitest run profile-card.test.tsx text-file-adapter.test.ts` 46/46 passed. `pnpm --filter @ocw/web typecheck` and Biome were clean on all touched files.

## Acceptance greps

- `grep -n "4 KB" text-file-adapter.ts profile-edit-dialog.tsx` returns nothing.
- `grep -n "export const PROFILE_LIMIT_KB" text-file-adapter.ts` returns one line (633).
- `grep -rn "4 KB limit\|up to 4 KB" apps/web` returns nothing.
- `grep -n "PROFILE_LIMIT_KB" profile-card.tsx` returns the import and the sentence.

## Deviations from Plan

### Auto-added

**1. [Rule 2, coordinator extra] Repeated section heading refused in the profile editor**
- **Found during:** Task 1
- **Issue:** The editor saves the person's raw Markdown. `parseProfileMarkdown` takes the first occurrence of a known heading as that section. If the person types `## Goals` inside "Who you are", the text below it becomes Goals, and the real Goals block silently turns into `other` text that the card no longer shows.
- **Fix:** `profileCardAdapter.write` refuses any known `## <heading>` that appears twice, using the parser's rules: trimmed line, with CRLF and CR normalized. It refuses before any request with the inline blocking sentence "“## Goals” appears more than once. Keep one heading per section and save again." An unknown `## ` heading or a `###` line is the person's own text and saves as written; the parser keeps it as other text without displacing a section. The style-only editor (memory review) was already covered: the server refuses any heading in the block (`invalid_review`), and the web maps that to "Keep the How to talk to you heading and edit only the text below it."
- **Files modified:** apps/web/lib/text-file-adapter.ts, apps/web/lib/text-file-adapter.test.ts
- **Commit:** df09f5e43

No other deviations. The client size and secret checks stay; the server re-checks both.

## Threat model

- T-33-09-01: the client size guard is convenience; the server refuses above `MEMORY_LIMITS.profileBytes` (unchanged).
- T-33-09-02: all ten values render through `UntrustedText`, asserted by ten `whitespace-pre-wrap` spans.
- T-33-09-03: secret refusal is unchanged on the card and the server.

## Known Stubs

None.

## Self-Check: PASSED

- FOUND: apps/web/lib/text-file-adapter.ts, apps/web/components/chat/profile-card.tsx (modified)
- FOUND: commits df09f5e43, 12ba2fed5
