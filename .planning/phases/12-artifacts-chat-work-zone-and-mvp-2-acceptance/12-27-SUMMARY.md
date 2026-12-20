---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "27"
subsystem: ui
tags: [work-zone, artifacts, preview, sharing, authorization]
requires:
  - phase: "12-20"
    provides: "Per-viewer links and server-checked delivery of bounded previews and originals"
provides:
  - "Confirmed publication from a selected host file to named recipients"
  - "Current per-reader file list with independent preview and download decisions"
  - "Exact grant and revocation controls with server generations"
affects: ["12-28", "12-29", "acceptance"]
actuals:
  tokens: 23823
  tasks: 2
  commits: 0
tech-stack:
  added: []
  patterns: ["Per-viewer abortable stores", "Visible roster intersection", "Explicit link redemption"]
key-files:
  created:
    - apps/web/components/work-zone/artifact-list.test.tsx
    - apps/web/components/work-zone/artifact-list.tsx
    - apps/web/components/work-zone/artifact-share.test.tsx
    - apps/web/components/work-zone/artifact-share.tsx
    - apps/web/lib/session-artifacts.test.ts
    - apps/web/lib/session-artifacts.ts
  modified:
    - apps/api/src/modules/work-session/artifact-access.int.test.ts
    - apps/api/src/modules/work-session/artifact-access.ts
    - apps/api/src/modules/work-session/artifact-redemption.int.test.ts
    - apps/api/src/modules/work-session/artifact-redemption.ts
    - apps/api/src/modules/work-session/artifact-routes.ts
    - apps/api/src/modules/work-session/file-authority.ts
    - apps/api/src/modules/work-session/folder-privacy.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/web/components/work-zone/files-panel.test.tsx
    - apps/web/components/work-zone/files-panel.tsx
    - apps/web/components/work-zone/session-panels.tsx
    - packages/contracts/src/session-artifacts.test.ts
    - packages/contracts/src/session-artifacts.ts
key-decisions:
  - "Keep checkout lookup separate from the per-viewer published list, including while the host is offline."
  - "Only the current session visibility roster can supply candidate IDs. The API also applies each candidate's live file permissions."
  - "Keep delivery capabilities out of stored or cached state and invalidate before replacing data."
requirements: [ART-01, ART-02, ART-03]
requirements-completed: []
coverage:
  - id: D1
    description: "Confirm a file, check its transfer and manage one recipient at a time."
    requirement: ART-01
    verification:
      - kind: automated_ui
        ref: apps/web/components/work-zone/artifact-share.test.tsx
        status: pass
    human_judgment: false
  - id: D2
    description: "Check preview independently of download and discard results after a reader change."
    requirement: ART-02
    verification:
      - kind: unit
        ref: apps/web/lib/session-artifacts.test.ts
        status: pass
      - kind: integration
        ref: apps/api/src/modules/work-session/artifact-redemption.int.test.ts
        status: pass
    human_judgment: false
  - id: D3
    description: "Use the effective storage policy and current checkout before offering a publication."
    requirement: ART-03
    verification:
      - kind: integration
        ref: apps/api/src/modules/work-session/artifact-access.int.test.ts
        status: pass
    human_judgment: false
  - id: D4
    description: "Check reading order, focus return and compact controls at enlarged text sizes."
    verification: []
    human_judgment: true
    rationale: "Static rendering tests do not observe a browser layout or magnification."
duration: 21min
updated: 2026-12-17
status: in_progress
---

# Phase 12 Plan 27 summary

**Files publishes one reviewed result, shows each reader only current files and offers download separately from a bounded plain-text preview.**

## Scope and provenance

Prepared in isolation on revision `7c18af89e33f1554273d541225fdecd373d4eaea`, frozen input digest `9921ee9147eef8b857a8dd02635d0fdb9ef98c6f40b7371b20ec702c5b3577f5`. The two tasks ran from 2026-12-17T15:48:57Z to 2026-12-17T16:09:54.350Z. The 14-file tracer digest is `52dfad5b0f516515c3aa0712bd53f99994a7f83dcc6f924329bf08051fb911f0`. The final 19-file digest is `ba752a133890771b19b97e4fc2a6e1feb9ba2a8bdd3706f364141cb44f3ab0e7`. The realized unified diff has 95,292 characters. All file paths are listed above.

This draft covers local implementation and its scoped checks. The integrated web selection passed 65 tests in five files. Type checks passed for the API, web, desktop and browser tests. The full local check and device review remain open.

## Accomplishments

- A current host selection offers Share only when the viewer, policy, checkout and recipient list match. The confirmation displays the relative file name, stable recipient identities, storage mode, retention and destination. A fresh choice is required after a changed source.
- An explicit submission mints one operation ID. Pending transfers are polled with a deadline. Only verified publication or a current server list can show success. Exact recipient changes carry the artifact version, share ID and generation.
- The Files panel continues showing authorized results when the host disconnects. It checks each preview and download separately, caps previews at 4,096 bytes, validates complete original bytes and releases temporary URLs. Losing access clears local rows and text before any replacement request.

## First failures and corrections

| Focus | First failing check | Wall seconds |
| --- | --- | ---: |
| Selected file | A verified selection had no Share control. Six existing cases passed. | 4.329 |
| List policy | The GET route rejected the opt-in projection with 400. | 21.835 |
| Contract | The list rejected the bounded policy. The other 44 assertions passed. | 1.101 |
| Private copy | No recipient remained after other readers lost file access. | 47.879 |
| Delivery | Raw responses lacked the allowed web origin. | 17.105 |
| Reader | The published result had no Preview control. | 1.568 |

Initial API type checking found six nullable or unparsed values in test assertions. The tests now parse the visibility and detail responses. Three focused red selectors omitted two, four and seven unrelated cases. Their full files subsequently passed. No final selection skipped any test.

## Local results

Wall times include local admission and runner startup. The runner column gives the test runner's own elapsed time. The first two 34-case runs passed before expanding to Task 2. The final two selections repeated both plan commands on the final source set.

| Selection | Result | Wall seconds | Runner |
| --- | --- | ---: | --- |
| 08-projection-regressions | 28 passed (28) | 74.156 | 60.89s |
| 09-contract | 45 passed (45) | 1.222 | 655ms |
| 11-access-green | 5 passed (5) | 18.512 | 18.03s |
| 14-tracer-green | 34 passed (34) | 4.317 | 3.98s |
| 17-tracer-repeat | 34 passed (34) | 4.570 | 4.23s |
| 20-cors-check | 13 passed (13) | 48.542 | 48.05s |
| 21-api-types | exit 0 | 45.912 | — |
| 26-neighbor | 266 passed (266) | 10.422 | 10.09s |
| 27-web-types | exit 0 | 1.865 | — |
| 28-lint | exit 0 | 0.484 | — |
| 29-pin-t1 | 34 passed (34) | 4.054 | 3.74s |
| 30-pin-t2 | 38 passed (38) | 4.414 | 4.10s |

The 28 checks covered the original access file, assigned permission ceilings, action controls and a reserved folder. The five-case repeat included the private owner-only regression. Counts overlap across selections. Biome reported eight pre-existing informational suggestions in the folder privacy fixture and no errors or warnings.

## Reproduction

Run from the project root with one worker and disposable application-role fixtures. TypeScript used a private incremental build metadata file for the web project. The commands below omit local admission wrappers and machine-specific paths.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-access.int.test.ts apps/api/src/modules/work-session/folder-privacy.int.test.ts apps/api/src/modules/work-session/permission-templates.int.test.ts apps/api/src/modules/work-session/action-grains.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/session-artifacts.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-access.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/artifact-redemption.int.test.ts apps/api/src/modules/work-session/artifact-preview.int.test.ts
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/file-mentions.test.ts apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/session-actions/session-actions.test.tsx apps/web/components/work-zone/control-surface.test.tsx apps/web/components/work-zone/changes-panel.test.tsx apps/web/components/work-zone/activity-panel.test.tsx apps/web/components/work-zone/prompt-state.test.ts apps/web/lib/workzone-queries.test.ts apps/web/lib/use-live-session.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json --tsBuildInfoFile "$PRIVATE_PROOF/web.tsbuildinfo"
pnpm exec biome check apps/web/components/work-zone/files-panel.tsx apps/web/components/work-zone/artifact-share.tsx apps/web/lib/session-artifacts.ts apps/web/components/work-zone/files-panel.test.tsx apps/web/components/work-zone/artifact-share.test.tsx apps/web/components/work-zone/artifact-list.tsx apps/web/lib/session-artifacts.test.ts apps/web/components/work-zone/artifact-list.test.tsx apps/web/components/work-zone/session-panels.tsx packages/contracts/src/session-artifacts.ts packages/contracts/src/session-artifacts.test.ts apps/api/src/modules/work-session/artifact-access.ts apps/api/src/modules/work-session/artifact-routes.ts apps/api/src/modules/work-session/file-authority.ts apps/api/src/modules/work-session/artifact-access.int.test.ts apps/api/src/modules/work-session/routes.ts apps/api/src/modules/work-session/folder-privacy.int.test.ts apps/api/src/modules/work-session/artifact-redemption.int.test.ts apps/api/src/modules/work-session/artifact-redemption.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/artifact-share.test.tsx apps/web/components/work-zone/files-panel.test.tsx apps/web/lib/work-session-files.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/artifact-list.test.tsx apps/web/lib/session-artifacts.test.ts apps/web/components/work-zone/files-panel.test.tsx
```

## Deviations from plan

- The original Files tab required a live host. The session panel now also uses the current file-view decision to show published results. The detail response includes the three relevant session-wide file decisions and excludes private reserved folders. Download stays file-specific.
- The list previously had no storage or candidate decision. An optional strict `sharing` projection reuses the existing visibility roster of at most 50 and the file reader checks. An owner with no eligible teammate may explicitly choose a private copy. This creates no self-grant. The default list response is unchanged.
- Fastify's raw response did not carry the web origin decision on split-origin deployments. The raw stream now copies only the application-approved origin and credentials, preserves Vary and exposes Content-Disposition to that origin.

## Qualifications

Browser and installed-client runs, enlarged-text inspection and the exact combined `pnpm verify` gate remain with integration. The installed bridge gained no new operation. Protected web bytes stay on the configured API origin. No provider, external CI or real user data was used. The coordinator must preserve the optional AI origin from Plan 12-28 when joining list changes.

## Self-Check: PARTIAL

All 19 final paths and their preimages were verified, including six new files. The local source digest and the exact commands above passed their local checks. No commit was attempted in this isolated preparation.
