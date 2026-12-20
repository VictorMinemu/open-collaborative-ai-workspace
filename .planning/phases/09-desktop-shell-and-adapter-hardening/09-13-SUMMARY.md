---
phase: 09-desktop-shell-and-adapter-hardening
plan: "13"
type: execute
status: complete
subsystem: work-zone
tags: [git, checkout, local-runtime, device-link, contracts]
requires:
  - phase: "09-05"
    provides: Negotiated checkout admission and immutable base evidence
  - phase: "09-09"
    provides: Protected per-session bindings and linked-tree identity
  - phase: "09-12"
    provides: Single-writer lifetime and ownership checks
provides:
  - A read-only checkout lookup for stopped sessions
  - Current working-copy observations and bounded patch frames with independent admission evidence
  - Shared optional evidence in the diff and changes response schemas
affects: ["09-14", "RUNTIME-08"]
tech-stack:
  added: []
  patterns: [protected historical lookup, bounded Git revision retry, whole-line redaction before trimming]
key-files:
  created: []
  modified:
    - apps/local-runtime/src/checkout-binding.ts
    - apps/local-runtime/src/daemon.test.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/diff-frame.test.ts
    - apps/local-runtime/src/diff-frame.ts
    - apps/local-runtime/src/git.test.ts
    - apps/local-runtime/src/git.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/work-session.test.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - The immutable checkout base and the observed HEAD are separate. Working-copy comparisons use the observed revision.
  - A historical lookup reuses the binding verifier without creating a record or acquiring a writer.
  - A partial observation retains its dirty flag even when no row or patch line fits.
requirements: ["RUNTIME-08"]
requirements-completed: []
actuals:
  tokens: 17354
  tasks: 2
  commits: 0
duration: "23 min"
completed: "2026-12-15"
---

# Phase 09 Plan 13: Checkout observations and Git projections

**The Local Runtime reports the admitted base and current revision separately. A stopped session can read only its verified tree, and incomplete responses retain the original dirty state.**

## Execution

Work began at 2026-12-15T13:16:09Z and completed at 2026-12-15T13:38:50Z. The isolated, non-Git execution copy came from graph-0912 `2192d27f85c02dab27932ac9fb55928285f970f1d2d55da0fa97bc84a26827ac`. The ten paths above changed from digest `a927831d687ba6c13c0f8bedaef0c2c8dddc578644467c14bedaac816845b2c4` to `0755de4390e5040ecd6def72c3f1c40932aead9b35297de122457df6baa70999`. The SHA-256 input is each sorted relative name, NUL, raw contents and NUL. The summary is excluded. The cost estimate uses 69,413 unified-diff characters divided by four and rounded up.

### Task 1. Resolve the actual checkout

- Reuse the owner, deployment, project and session binding checks. Recheck the registered root, linked worktree and Git administrative directory across asynchronous reads. An unknown or substituted binding returns `checkout_unavailable`. A missing record creates no state and starts no adapter.
- Read an active or stopped linked tree after a later commit, including a detached HEAD. Keep legacy history unknown. A known non-Git session remains patch-free across restart.
- Compare status, counts and patch against the observed commit, or against the empty tree for the repository's SHA-1 or SHA-256 format. Retry one revision or status race and return unavailable on repeated movement.

### Task 2. Validate and bound both projections

- Share the optional `baseState`, `baseSha`, `dirty` and opaque `projectLocalId` across Device Link, `WorkSessionDiff` and `WorkSessionChanges`. Only a committed base carries a full digest. Legacy hexadecimal revision abbreviations remain readable.
- Reject unsafe path or rename fields and unsafe patch headers. For a legacy frame mixing valid and invalid rows, retain the established safe subset and mark loss explicitly. Current checkout frames reject invalid rows.
- Read untracked regular files through a checked handle. Omit symlinks, hard links, files over 2 MiB and input beyond 8 MiB in aggregate. These omissions mark truncation. Redact before the 500 KiB patch cut. Limit files to 5,000 and measure escaped JSON against the device limit with 4,096 bytes of headroom.
- Pin valid and rejected responses in the daemon, contracts and protocol consumer. Synthetic remote, credential and host-path markers stay out of responses and failure logs.

## Local verification

Every Vitest selection used the unit project with one worker from the execution root. All repositories, accounts, remotes and servers were disposable fixtures. Each row refers to a separate run. Selections overlap.

| Check | Outcome | Vitest duration |
| --- | --- | --- |
| Checkout tracer before implementation | 9 failed, 258 passed | 85.29 s |
| Checkout tracer after implementation | 269 passed | 85.46 s |
| Required tracer repeat before expansion | 269 passed | 87.95 s |
| Projection selection before expansion | 18 failed, 167 passed | 11.00 s |
| Projection selection during refinement | 1 failed, 184 passed | 12.95 s |
| Checkout tracer on final sources | 276 passed in 3 files | 98.17 s |
| Projection selection on final sources | 188 passed in 5 files | 12.26 s |
| Daemon, Codex and inventory on final sources | 477 passed in 4 files | 89.56 s |
| CLI, Device Link, redaction and protocol consumers on final sources | 156 passed in 6 files | 83.66 s |

The initial failures included the base disappearing after a later commit, a stopped session with no valid binding returning a parent patch, and a missing common observation for SHA-1, SHA-256 and a racing HEAD. The second selection exposed stripped or unsafe fields, a followed untracked symlink, truncation before redaction and missing file-count enforcement. The intermediate escaped-byte test caught a sanitizer treating repeated literal backslashes as a network path. Focused red cases also pinned malformed patch headers, local path removal in context lines, bounded binary reads and a legacy revision containing a path. Full final selections had zero skipped tests. Earlier name-filtered diagnostics excluded unrelated cases only.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/git.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/checkout-binding.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/diff-frame.test.ts packages/contracts/src/work-session.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/sanitize.test.ts packages/contracts/src/contracts.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/cli.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/redact-parity.test.ts packages/protocol/src/index.test.ts packages/protocol/src/events.test.ts packages/contracts/src/project-git.test.ts
pnpm --filter @ocw/local-runtime --filter @ocw/protocol --filter @ocw/contracts --filter @ocw/api --workspace-concurrency 1 run typecheck
pnpm exec biome check apps/local-runtime/src/git.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/daemon.ts apps/local-runtime/src/daemon.test.ts packages/contracts/src/device-link.ts apps/local-runtime/src/diff-frame.ts apps/local-runtime/src/diff-frame.test.ts packages/contracts/src/work-session.ts packages/contracts/src/work-session.test.ts apps/local-runtime/src/checkout-binding.ts
uvx --offline --from semgrep==1.178.0 semgrep scan --config .semgrep/rules.yml --error --quiet --json --metrics=off --disable-version-check --no-git-ignore --jobs=1 apps/local-runtime/src/git.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/daemon.ts apps/local-runtime/src/daemon.test.ts packages/contracts/src/device-link.ts apps/local-runtime/src/diff-frame.ts apps/local-runtime/src/diff-frame.test.ts packages/contracts/src/work-session.ts packages/contracts/src/work-session.test.ts apps/local-runtime/src/checkout-binding.ts
```

All four no-emit typechecks passed under the shared local slot in 55 s including queue time. Biome checked the ten changed paths. Offline Semgrep 1.178.0 scanned the same ten paths with zero findings and zero errors.

## Deviations from Plan

1. **Rule 2. Missing read-only binding access.** With coordinator approval, task 1 also modified `apps/local-runtime/src/checkout-binding.ts`. Both writers and readers use the original protected record format and subject validation. The read path can fail without creating directories, records or worktrees.
2. **Rule 1. Existing positive fixtures needed a real session.** Two daemon cases now start their own synthetic sessions before requesting a diff. The original content and frame-size assertions remain intact. A separate negative case checks unavailable history.
3. **Rule 3. Stale inventory input.** Only the two previously corrected RUNTIME-05 rows were supplied during the inventory command, as authorized. The input digest changed from `26ea23daf89fec4b4163d19398a1c35344551df4d905e05ad691e07ec88a2773` to `e9b5de55b8f8008a9424b187229db18ca38dc832a90bdbcea415903b4473d827` for that run. Afterward the original bytes and digest were restored. This planning input is excluded from the source changes.
4. **Execution boundary.** The coordinator owns shared planning records, integration and commits. No Git state was changed in any project. The local-only workflow requires a successful `pnpm verify` on the exact combined tree before a commit.

## Remaining gates

RUNTIME-08 stays open for the 09-14 API and UI work. This run covered contract decoding and local production of observations. It did not exercise the database, live providers, external CI, release builds or real host sessions. Cross-platform qualification, signed-in end-to-end checks, later independent DIFF_VIEW enforcement and the combined verification remain separate.

## Self-Check: PASSED

Verified all ten source files and their aggregate digest, the test selections, restored planning input and summary metadata. Every required check ran to completion.
