---
phase: 10-worksession-core
plan: "12"
subsystem: work-zone
tags: [prompt-identity, queue, audit, PostgreSQL]
requires:
  - phase: 10-11
    provides: Protected revisions, immutable prompt provenance and tenant-scoped operation receipts
provides:
  - Serialized prompt edits and cancellations with role checks and conflict facts
  - A single next slot plus stable priority order across account changes and reconnects
  - Individual, content-free attempt and outcome records
affects: [10-13, 10-14]
tech-stack:
  added: []
  patterns:
    - Lock the operation key, session and prompt rows in that order.
    - Compare both versions and publish a single revision for each changed batch.
    - Project original identity from stored prompts and correlate attempts using existing grants.
key-files:
  created:
    - apps/api/src/modules/work-session/queue-order.int.test.ts
    - apps/api/src/modules/work-session/queue-order.ts
    - apps/api/src/modules/work-session/queue-version.int.test.ts
    - docs/adr/0087-work-prompt-identity-and-order.md
  modified:
    - apps/api/src/modules/work-session/account-switch.int.test.ts
    - apps/api/src/modules/work-session/assign.int.test.ts
    - apps/api/src/modules/work-session/assign.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/dispatch-authority.int.test.ts
    - apps/api/src/modules/work-session/prompt-identity.int.test.ts
    - apps/api/src/modules/work-session/prompt-identity.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/modules/work-session/steer.ts
    - apps/api/src/workzone.int.test.ts
    - packages/contracts/src/work-session.ts
key-decisions:
  - Only the original human author may alter a waiting instruction before the first dispatch.
  - Reorder and cancellation require separate rights and never transfer authorship.
  - A fresh pin replaces the previous one. Stale writers must reread the queue.
  - Existing keyless clients remain supported until the coordinated 10-14 rollout.
requirements: [WZ-03, WZ-04, WZ-05]
requirements-completed: []
coverage:
  - id: P1
    requirement: WZ-03
    description: Concurrent controllers must resolve a stale version and cannot change someone else's text.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/queue-version.int.test.ts#two writers use one version and only one edit commits"
        status: pass
      - kind: integration
        ref: "apps/api/src/workzone.int.test.ts#shared queue: reorder, edit and cancel while a prompt runs"
        status: pass
  - id: P2
    requirement: WZ-05
    description: One waiting order survives reconnect and dispatch.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/queue-order.int.test.ts#the same ordered IDs survive reorder, two run-next races and a reconnect"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/queue-order.int.test.ts#consumes a pin when the queued prompt actually steers"
        status: pass
  - id: P3
    requirement: WZ-04
    description: The audit retains original authors and distinguishes attempts from usage.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/prompt-identity.int.test.ts#the audit reconstructs the delivery attempt without reading text"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/account-switch.int.test.ts#the same frame replayed (offline log) changes nothing more"
        status: pass
actuals:
  tokens: 24725
  tasks: 3
  commits: 0
duration: 34m 22s
completed: "2026-12-16"
status: complete
---

# Phase 10 Plan 12 — Work Zone prompt mutations, order and audit

**Two controllers can manage a shared queue. Only the author can edit an unstarted human instruction. A stale version leaves the queue untouched.**

Started 2026-12-16T01:39:38Z. Finished 2026-12-16T02:14:00Z. The three tasks changed 17 source and test files including one proposed ADR. The realized unified diff contains 98,899 characters. Its estimate uses four characters per token.

## Results

1. Prompt mutations accept one action, with an operation ID and both current versions. The API locks the session before prompt rows, checks the exact parent and current rights, and records protected prior versions. An identical authorized retry returns the committed outcome. Reuse for another intention conflicts. Successful edits keep the author and original attachments, reject slash commands and exclude the edit from learning. DELETE and PATCH cancellation use the same decision. Session detail offers private action hints for the viewer.
2. The queue ranks the single next slot first, then high, normal and low priority, position, creation time and ID. A move must stay in its band. A fresh pin displaces the previous one. Running and joined prompts remain outside the mutable order. Placement changes and batch returns publish coherent revision numbers. Reconnect preserved the order and the next real command used the selected prompt.
3. The audit records actor, prompt, author, origin classification, execution device, session, modes, status and attempt identity. It preserves the original operation separately from the mutation operation. Joined work can reference the parent attempt. Replacement attempts keep distinct grants. A late result created no second usage receipt. Archive and assignment identify every affected prompt. ADR-0087 records A2, A3, concurrency and the compatibility window.

## Source identity

The isolated parent contained 7,017 tracked inputs with digest `192bc5c1ac4cdb81b4d98bef6e8d79a6cb865e5496107a4392eeaaaa79c24709`. Original bytes were saved before edits and the remaining parent inputs were rechecked.

| Scope | SHA-256 |
| --- | --- |
| First verified tracer, seven files | `f2d0da30b7dc366212f908880e9740eed371523cd6c146a5df27120a9c74b741` |
| Task 2 handoff, fourteen files | `b3a98551e60e46368e76ef9823801ae3edb8f1137cea5b798e2d3ff67df12c3f` |
| Twelve planned files | `249304f35cb2c18828bde1172a56097aeaec7bcd36bdf766bfdf96bd0a9fa240` |
| Five approved additions | `c730218e1ea773266797dffc1980c41bcab8fac3fde3c4031c6ed5d7c2ff0026` |
| All seventeen delivered files | `ba8b5685352b464bba29ec75dfd8aa618b718d4a6a3163b6ce885a31c5d8cd38` |
| Sorted sources.sha256 | `de186afc04ce4b9a89f5b09023f66600289c22f363fac9ac19693b1af48e0186` |
| Private checks.tsv | `1a9f6ed24eca02f50a16563551b2c78e7b464babaa23ceb88f1f777978cd6a26` |

Each source digest concatenates sorted repository-relative path, NUL, raw bytes and NUL for each included file. The manifest uses a per-file SHA-256 and two spaces before the relative name. The summary is outside the source digest.

## Local verification

From the repository root, the isolated PostgreSQL and Redis checks used `pnpm exec vitest run --project integration --maxWorkers 1` through the shared database slot. Unit checks used `pnpm exec vitest run --project unit --maxWorkers 1` through the compiler slot. Each selection below uses complete files. Integration basenames refer to `apps/api/src/modules/work-session/<name>.int.test.ts`, with `workzone` and `realtime-reauth` directly under `apps/api/src`. Local fixtures used synthetic principals and test devices.

| Receipt | Selection | Observed result | Duration |
| --- | --- | --- | --- |
| t1-author-red | Name-filtered workzone probe | Setup error, no assertions ran and 26 were filtered. Excluded from proof. | 13.79 s |
| t1-workzone-red | workzone | 25 passed, 1 failed. A different author could edit. | 28.96 s |
| t1-version-red | queue-version, dispatch-authority | 9 passed, 5 failed. Conflicting writes succeeded. | 28.83 s |
| t1-green | queue-version, prompt-identity, workzone | 36 passed, 1 failed. A malformed versioned request returned a grant denial. | 55.87 s |
| t1-verified | Same tracer after validating the complete envelope at entry | 37/37 passed | 57.76 s |
| t1-repeat | Independent tracer repeat before Task 2 | 37/37 passed | 49.19 s |
| t1-controls | queue-version, dispatch-authority, slash, permission-templates, action-grains | 52/52 passed | 67.48 s |
| t1-daemon | Four unit files listed below | 342/342 passed | 87.91 s |
| t2-order-red | queue-order, assign | 5 passed, 3 failed. Insertion, pinning and assignment lacked coherent revisions. | 24.04 s |
| t2-green | queue-order, queue-version, account-switch, workzone, assign | 54/54 passed | 81.85 s |
| t2-daemon | Four unit files | 342/342 passed | 89.47 s |
| t3-audit-red | prompt-identity, account-switch | 22 passed, 2 failed. The original identity and replacement attempt were incomplete. | 35.74 s |
| t3-batch-red | queue-order, assign | 6 passed, 2 failed. Missing join and incomplete cancellation evidence. | 25.52 s |
| t3-green | prompt-identity, usage-receipts, usage-coverage, workzone, queue-order, assign, account-switch, queue-version | 65/65 passed | 117.70 s |
| t3-controls | Nineteen integration files listed below | 297/297 passed | 282.74 s |
| t3-units | Seven unit files listed below | 812/812 passed | 114.33 s |

The final controls used start, access, backstop, viewer-fields, steer, turn-mode, bot-dispatch, browser-approvals, memory-growth-prompt, settle, realtime-reauth, dispatch-authority, slash, permission-templates, action-grains, bot-start, proposals, prompt-identity, account-switch. The two affected test files ran again after simplifying string construction. The four unit files were `packages/contracts/src/work-session.test.ts`, `packages/contracts/src/work-steer.test.ts`, `apps/local-runtime/src/git.test.ts` and `apps/local-runtime/src/daemon.test.ts`. The seven-file selection also included `apps/local-runtime/src/claude/claude-runtime.test.ts`, `apps/local-runtime/src/codex/codex-runtime.test.ts` and `apps/local-runtime/src/device-link.test.ts`. No successful selection skipped a test. Repeated cases are separate runs.

The compiler slot ran `pnpm --filter @ocw/api run typecheck`, `pnpm --filter @ocw/contracts run typecheck` and `pnpm --filter @ocw/web run typecheck`. All passed. Final API, contracts and web checks took 51 s, 3 s and 9 s, followed by an API recheck in 44 s. `pnpm exec biome check` passed across the sixteen TypeScript inputs. Eight informational template-string suggestions remain in the existing dispatch-authority fixture. No unsafe formatter fixes were applied.

## Deviations from plan

- **Rule 1 — Validation order.** The first green run identified the incorrect response for malformed versioned input. Validate those requests at the boundary. Keyless mixed patches still check the earlier action prerequisites before rejecting the combination.
- **Rule 2 — Current authority.** The dispatch-authority regression now exercises an author's own successful edit, an independently authorized third-party reorder, a cross-author denial with unchanged rows and revision, and loss of authority before delivery.
- **Rule 2 — Batch membership.** The steer and assignment paths also remove queued prompts. Clear the consumed slot and use the same revision publisher there. The assignment fixture checks one revision and an individual audit record per cancelled instruction.
- **Rule 2 — Replacement evidence.** The account-switch fixture compares actual grant IDs, delayed results and usage on the replacement attempt.

## Remaining gates

WZ-03, WZ-04 and WZ-05 remain open for combined review. Keep the 10-13 invocation work and the coordinated 10-14 envelope requirement separate. A keyless legacy caller cannot deduplicate its own retries or prove a snapshot version. A missing historical origin or grant stays unknown.

The isolated copy has no Git metadata. The coordinator owns joint verification, GSD records and commits. There are no task commits here. Run `pnpm verify` on the exact integrated tree before committing. This local proof does not establish browser, physical device or signed release acceptance. No real provider or external CI was used.

## Self-Check: PASSED

All seventeen source files exist. Their sorted per-path hashes and aggregate match the handoff. The original parent graph and file scope were checked. No new skipped tests, unfinished implementations or extra source files were found.
