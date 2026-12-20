---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "07"
status: complete
subsystem: local-runtime
tags: [work-zone, artifacts, files, containment, runtime]
requires:
  - phase: "12-01"
    provides: "Protected upload boundary and immutable storage candidate"
  - phase: "12-02"
    provides: "Explicit selection and bounded publication contract"
provides:
  - "An open-file identity check against the selected checkout"
  - "Inspection of a bounded document before one protected upload"
affects: [12-09, 12-11, 12-14, 12-16]
tech-stack:
  added: []
  patterns: [Descriptor validation, live policy checks, single-consumer streaming]
key-files:
  created:
    - apps/local-runtime/src/session-artifact.test.ts
    - apps/local-runtime/src/session-artifact.ts
    - docs/workzone/artifact-checks.md
  modified:
    - apps/local-runtime/src/session-files.ts
    - apps/local-runtime/src/session-inventory.ts
    - packages/contracts/src/session-artifacts.test.ts
    - packages/contracts/src/session-artifacts.ts
key-decisions:
  - "Check the original descriptor and current name against the selected inventory after each wait."
  - "Limit inspection to strict UTF-8 text and Markdown with a one MiB ceiling."
requirements: [ART-01, ART-03]
requirements-completed: []
duration: 13min
completed: 2026-12-16
actuals:
  tokens: 11291
  tasks: 2
  commits: 0
---

# Phase 12 Plan 07 · Check the selected host document before upload

**The host checks a selected document against its open descriptor, current file name and active lease. It inspects the complete bounded content before offering a single consumable stream to the protected uploader.**

## Behavior and trust boundaries

- The reservation and selected inventory must match the registered checkout. A different reservation for the same directory fails. The extra change to `session-inventory.ts` supplies `matchesOpenFile` while preserving existing lookup frames. Descriptor and name checks cover file identity, size and nanosecond timestamps around asynchronous work.
- A live decision after containment must authorize storage. The tightest applicable size limit and deadline apply. The policy accepts strict UTF-8 `.txt`, `.md` and `.markdown` content up to 1 MiB. Binary data, active or executable content, blocking findings and late or unavailable inspection results prevent continuation. The two-second inspection budget discards late results. These checks do not establish general malware safety.
- The callback borrows one chunk at a time. The helper recomputes the digest and rechecks selection at chunk boundaries and before reporting success. It clears outstanding bytes and the private snapshot and closes the descriptor on exit. Successful preparation authorizes only the next confirmation step.

## Test-first evidence and corrections

1. The first offline launcher stopped in 0.149s before Vitest because its temporary home lacked the installed package-manager cache. Reusing the existing cache preserved offline operation. The first behavioral case failed in 2.528s when a path-only read hashed a different file of equal length. Descriptor and inventory checks restored 76/76 in 3.044s and 2.758s on the same six first-task paths.
2. A blocking finding crossing a 64 KiB read boundary reached a manifest. That case failed in 1.546s with 41 others filtered. Whole-input checks passed 145/145 in 10.364s. Four of 65 further cases failed in 1.824s on withdrawn eligibility, abandoned bytes, lease error detail and executable bits. Corrected lifecycle checks passed 65/65 in 1.970s.

| Final selection | Passed | Wall seconds |
| --- | ---: | ---: |
| Artifact source, session files and inventory | 100/100 | 3.148 |
| Artifact contracts, sensitive data and source checks | 149/149 | 11.741 |
| File contract, runtime files and storage mocks | 61/61 | 10.419 |
| Prompt files and protocol | 31/31 | 1.711 |

No final case was skipped. Contracts, runtime and protocol type checks passed in 3.798s, 3.783s and 2.084s. Biome checked the six TypeScript files in 0.251s. The filesystem suite used disposable fixtures on the current host.

Implementation status covers the two local tasks and the checks recorded here. The evidence applies to the isolated source manifest.

## Reproduction commands

The commands use public workspace paths and omit private scheduler and output settings. Repeated selections overlap.

```bash
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/session-artifact.test.ts apps/local-runtime/src/session-files.test.ts apps/local-runtime/src/session-inventory.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/session-artifacts.test.ts packages/contracts/src/sensitive-data.test.ts apps/local-runtime/src/session-artifact.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-session-files.test.ts apps/local-runtime/src/session-files.test.ts apps/api/src/modules/artifact/storage.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/work-prompt-files.test.ts packages/protocol/src/index.test.ts
pnpm exec tsc --noEmit -p packages/contracts/tsconfig.json
pnpm exec tsc --noEmit -p apps/local-runtime/tsconfig.json
pnpm exec tsc --noEmit -p packages/protocol/tsconfig.json
pnpm exec biome check apps/local-runtime/src/session-artifact.test.ts apps/local-runtime/src/session-artifact.ts apps/local-runtime/src/session-files.ts apps/local-runtime/src/session-inventory.ts packages/contracts/src/session-artifacts.test.ts packages/contracts/src/session-artifacts.ts
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 7 paths above are compared with the preparation input containing 12-01 and 12-02. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 45,163 characters. The estimate rounds up after dividing by four and excludes this summary. Duration is the rounded span of the recorded checks from 18:51:09 to 19:04:36 UTC on 2026-12-16, including waits. This measure uses the first and last receipt timestamps.

- Existing inputs SHA-256 `d04fd4f87d99cc491dbfbdef034ce443e9f0a585e472c4f69dfe8a4bd820e8cb`
- Source SHA-256 `6e6c038d28cae5698371daa0a41ed56647e68d6cafeb5856448cfdc9f109bc2d`
- Per-file manifest SHA-256 `a4d32a562ad12ec83dfc24e8866fe7d8cacb93bad9c3e43a5157a4a249ec052d`
- Baseline graph SHA-256 `010b0e958b3ca8ff140ef43dc1819974dabd431e5e1a84d8a2b7c9e27a302f0d`
- Check index SHA-256 `5137f5b1b5c17c9afd559a808f9ab553ddbb85affb1300e663534128a6da5508`
- Command index SHA-256 `f948aeb6b5204cbeb5aaeb8e128166de3fee34ffcd0ace9fb4e2f5d9d434e943`
- Post-test source manifest SHA-256 `a4d32a562ad12ec83dfc24e8866fe7d8cacb93bad9c3e43a5157a4a249ec052d`

## Remaining checks

The 12-09 preparation input differs at `session-inventory.ts`. Recheck the integrated inventory, including the 11-12 prompt helper. Native Windows and Linux filesystem behavior, authenticated claims, actual encrypted transport and end-to-end publication require separate evidence. The combined tree still requires local `pnpm verify` before any commit. Requirements, formal plan closure and phase acceptance remain open.

## Self-Check: PASSED

Verified all 7 source hashes and the aggregate against the isolated preparation manifest. Rehashed 24 indexed logs against the command records. Matched both isolated copies and the post-test manifest. Six of seven files also matched the later 12-09 preparation input.
