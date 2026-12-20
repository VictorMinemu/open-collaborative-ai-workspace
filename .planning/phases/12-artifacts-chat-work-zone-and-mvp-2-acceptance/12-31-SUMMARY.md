---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "31"
status: complete
subsystem: testing
tags: [work-zone, files, artifacts, playwright, authorization]
requires:
  - phase: "12-10"
    provides: "Revision-checked storage settings"
  - phase: "12-29"
    provides: "Integrated web result controls"
  - phase: "12-30"
    provides: "Signed desktop rehearsal with protected storage and named file permissions"
provides:
  - "Isolated web actors and a signed host for the Files and chat rehearsals"
  - "Browser cases for an interrupted status reply, access withdrawal and storage disablement"
affects: ["12-32", "12-33", "12-35"]
tech-stack:
  added: []
  patterns: [isolated signed host, bounded byte counting, independent reader sessions]
key-files:
  created:
    - e2e/support/artifact-browser.test.ts
    - e2e/support/artifact-browser.ts
    - e2e/tests/work-zone-artifacts.spec.ts
  modified:
    - e2e/tests/work-zone-policy.spec.ts
key-decisions:
  - "Hold the web status reply while preserving the original signed device connection."
  - "Check the first and second encrypted object reads separately and retain only byte counts."
requirements: [ART-01, ART-02, ART-03, ART-06]
requirements-completed: []
duration: 34min
completed: 2026-12-17
actuals:
  tokens: 13143
  tasks: 2
  commits: 0
---

# Phase 12 Plan 31 · Web file sharing and revocation

**The browser scenarios use a paired daemon with a synthetic Claude Code adapter, a project owner, a Collaborator and an independent reviewer. Both layouts passed the local browser checks.**

## Implementation and boundaries

1. The guarded fixture checks the web receipt before setup, registers a disposable project, sets separate session permissions and compares streamed downloads with a host SHA-256. The tracer selects a mention without publishing, shares only after confirmation, holds the terminal transfer status reply across reload and checks the operation, transfer, publication, private delivery and redacted audit. Cases distinguish a missing grant, wildcard, missing parent, higher denial, unrelated file and separate tenant. The observer accepts only scoped IDs and aggregate counts. The worker receives no database credentials.
2. The second case checks a real held read before any bytes and after one 256 KiB chunk. The reviewer supplies an independent positive control. The case covers wrong reader, withdrawal, regrant, natural expiry, retained session rights, preview removal, keyboard focus, reduced motion and enlarged text. The policy case disables storage during verification, restores it explicitly and requires a fresh publication. The extra policy case registers only under the protected profile.

## Local checks

The initial four-file SHA-256 was `7062cbd450da8f8bd44badca9bc0d39de7dfa55490fd79532898db8207e805dd` on source graph `a599ad983454e61f3965cec02d5d5fd8210cc5c3b856bc26faa27c4124880da6` with the separate observer client `ee1a90c5ae694a432b4dab389aa9e5256304e9c11d8f6f5129ab2676eaf9ea3b`. The revised four-file SHA-256 is `9592a5dc9146a87f0e42f44ebcd2df858f0c0680922e209f16fd1f366bac5793`. A separate two-file actor change has SHA-256 `26d081e643a45722cc12116846d7bc79ecf042f4069f6bae1e9e60f931121720`. The four-file change adds 52,571 characters. The task count remains open pending the planned checks.

- `pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-browser.test.ts` first failed collection with the missing helper. The first executable run passed 2/3 in 676 ms with the project entry missing. The first guard check expected the internal error and passed 2/3 in 478 ms. Matching the public receipt rejection gave 3/3 in 579 ms. The second regression passed 3/4 in 435 ms with the held-read assertion absent, then 4/4 in 483 ms. The final repeat passed 4/4 in 538 ms, one file, no skips. These counts overlap.
- `pnpm exec tsc --noEmit --project e2e/tsconfig.json` passed in 3.625 s wall time. Earlier diagnostics concerned the pairing review callback, then the missing observer and its initial key narrowing. The corrected observer is a separate input.
- `pnpm exec biome check e2e/support/artifact-browser.ts e2e/support/artifact-browser.test.ts e2e/tests/work-zone-artifacts.spec.ts e2e/tests/work-zone-policy.spec.ts` passed all four files in 19 ms after formatting and using template strings.

## First browser setup failure

The coordinator reported that the initial protected run stopped at project membership. A developer cannot lead a unit. The synthetic owner is now invited as a lead and both authenticated sessions check that role. The Collaborator and reviewer remain developers, and the independent non-reader remains standard. The shared cleanup helper preserves the original failure even when a later release fails. It retains the timeout, reverse release order and rejection of a failed cleanup after a successful run.

The role regression went from 3/4 in 148 ms to 4/4 in 123 ms. On the revised inputs, `pnpm exec vitest run --project unit --maxWorkers 1 e2e/support/artifact-browser.test.ts e2e/support/artifact-actors.test.ts e2e/support/artifact-desktop.test.ts` passed 27/27 in 1.44 s without skips, including the cleanup and browser checks. The same TypeScript command passed in 3.309 s wall time. Biome checked the four paths above plus `e2e/support/artifact-actors.ts` and `e2e/support/artifact-actors.test.ts` in 16 ms with no changes.

The coordinator's next run reached the owner checks at both widths. The unassigned creator's detail response omits Full control. Both actual template writes require that permission through `participants.ts`. The revised assertions check each returned permission separately and verify management on the published item. The three unit files again passed 27/27 in 1.59 s. TypeScript passed in 3.456 s wall time and Biome checked all four plan paths in 41 ms.

The coordinator reported one remaining failure during the desktop panel accessibility scan at 200% text size. The mobile run had no reported failure. The protected case now waits for fonts and transitions in both themes before checking the entire panel. The reporter can identify the blocking category from its source position without storing page content or node details. The regression first passed 4/5 in 466 ms and the same three unit files then passed 28/28 in 1.99 s. TypeScript passed in 3.427 s wall time and Biome checked the four files in 40 ms. That run required a repeat on both layouts.

## Deviations and pending evidence

The lost reply is the browser's completed `GET /artifacts/transfers/:transferId`. A replacement device connection invalidates the transfer. The API's separate `apps/api/src/modules/artifact/completion-recovery.int.test.ts` covers loss of the device completion receipt. No device interruption is claimed here.

The desktop run that failed the panel check was repeated on both layouts. The artifact and policy group passed 14 application cases and one setup in 281.739 seconds. The separate visibility group passed seven cases and one setup in 123.486 seconds. Both groups used the same production web build (build ID digest `fb41bb06f0f072787ad6b300b2b8b2492063c9cccc4bdf1f3fcb35d9d6b6fef7`) with fresh fixtures. There were no skips, retries or unexpected results. Both private cleanup receipts passed.

The one-worker PostgreSQL run passed all eight URL redemption cases, all eight sweeper cases, 24 admission cases and 12 handoff races in 79.147 seconds. The latter two suites also support plan 32. The combined unit run included all five browser helper cases.

## Self-Check

Both automated tasks passed locally. The shared build was tested before a subsequent chat card refresh correction. Repeat the protected checks on the final combined revision. Physical keyboard and screen-reader review, Compose acceptance and final verification are recorded independently. No real provider was used.
