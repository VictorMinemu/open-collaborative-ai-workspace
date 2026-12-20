---
phase: 09-desktop-shell-and-adapter-hardening
plan: "14"
type: execute
status: complete
subsystem: work-zone
tags: [git, checkout, signed-device, authorization, react-query]
requires:
  - phase: "08-15"
    provides: Signed device generation and current connection checks
  - phase: "08-17"
    provides: Device identity lifecycle checks
  - phase: "08-19"
    provides: Signed pairing fixtures and live device authority checks
  - phase: "09-05"
    provides: Immutable checkout admission
  - phase: "09-09"
    provides: Binding to the selected working copy
  - phase: "09-13"
    provides: Bounded Git results and shared checkout projection schemas
provides:
  - One response per dispatched command on the current device connection
  - A fresh tenant and viewer decision before returning a patch or recording its summary
  - Separate start and current revisions in Changes with revocation-aware browser queries
affects: ["09-15", "09-37", "RUNTIME-08", "WZ-10"]
tech-stack:
  added: []
  patterns: [single-use socket dispatch, fresh post-wait resolver decision, viewer-scoped cache]
key-files:
  created:
    - apps/api/src/modules/work-session/checkout-diff.int.test.ts
  modified:
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/bot-read.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/visibility.ts
    - apps/web/components/work-zone/changes-panel.test.tsx
    - apps/web/components/work-zone/changes-panel.tsx
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
key-decisions:
  - Keep the existing read decision for unassigned sessions without a separate diff grant. Honor the resolver when it supplies a template or an applicable diff decision.
  - Reserve the patch for the requesting HTTP call. Send its bounded summary only on the requesting viewer's private topic.
  - Show the repository name associated with the authorized session project. Do not display the device's local handle.
requirements: ["RUNTIME-08"]
requirements-completed: []
actuals:
  tokens: 22295
  tasks: 2
  commits: 0
duration: "32 min"
completed: "2026-12-15"
---

# Phase 09 Plan 14: Authorized working-copy changes

**Changes shows the repository, branch, immutable starting commit and current HEAD. A signed device can answer only its own live dispatch. Losing access during the wait prevents the viewer from receiving a patch or recording a new summary.**

## Execution

Work began at 2026-12-15T14:03:42Z and completed at 2026-12-15T14:36:07Z. The local execution copy came from graph-0819 `c6f1d0daf6052d9b275a1f6e62cd58b058504f258e221d07a7ed4a501e1eb59e`. The coordinator released the hub and session service after the signed and legacy device checks. The prerequisite records showed 50 of 50 PostgreSQL tests across six files in 121.17 s and 327 of 327 runtime tests across five files in 124.22 s.

| SHA-256 coverage | Digest |
| --- | --- |
| Ten existing files before edits, including the additional historical reader | `1e354c4e6224af573c1395b228cc41aa9e6bd18e44d0b03d76774e6109b9d132` |
| Five planned API files after the tracer | `04cca187e80f0000977c9b34742d2da49fe5326bfc2236553df0cfa763b0c212` |
| Ten planned source and test files | `d5cf831817ea7018cfa0f442387e92ff18820e425a41b0e5ea0dd6f3dddd0e5a` |
| All eleven changed source and test files | `3d7be2eefc0c1a92bc06b410fa65aea470bde54e29dee21f0ede9789d9b7231f` |

Each sorted relative filename was followed by NUL, its raw contents and another NUL. The summary is excluded. The estimate uses 89,179 unified-diff characters divided by four and rounded up.

### Task 1. Authorize both sides of the device wait

The hub subscribes before enqueue and binds a pending result to the actual socket write. It removes that entry before the first asynchronous step. A positive command acknowledgement may arrive before the result. A negative acknowledgement, link replacement or disconnection retires the pending wait. The daemon receives only the standard project handle. The authenticated socket, command, session, project, device generation, owner and admission are checked before relay. A historical session cannot gain a starting commit from a current observation.

The route opens a new tenant transaction after the reply and reloads principal facts and rules. The normal HTTP permission cache spans the original request, so it cannot supply this second decision. The route also checks the signed identity again, excludes private folders and rechecks access after possible database waits. An on-demand summary goes to the requesting viewer without the patch. The pre-existing post-turn summary on the session stream retains only its bounded, viewer-neutral fields. A rejected reply changes neither branch nor session totals.

The signed test peer uses the real approval, exchange and socket path. It exercises a positive patch, the private summary, replay, another tenant and device, wrong session or project, changed or missing admission, invalid paths, unavailable checkout, historical unknown, automatic post-turn summaries, audience withdrawal, a late read denial, replacement and revocation. A drain acknowledgement establishes ordering. The late denial test holds the accepted reply before the route resumes and inserts the rule into the disposable database.

### Task 2. Show revisions and clear withdrawn data

The panel labels the comparison as working-copy changes. It shows both full hashes, handles a detached checkout, no commits, unknown history, no Git, offline or unavailable trees, untracked files and partial results. The repository label comes from the authorized project ID and name on the session. Files without patch bodies have no dead link. Patch headings use native buttons and keyboard users can focus and scroll long lines.

The query key includes the session, organization, viewer and sign-in. A new authorization attempt clears earlier data. Cancellation and viewer changes prevent late completions from restoring it. A removal cancels a queued refresh. Multiple permission events request one new read for each active observer group. A new automatic summary refreshes the active panel even when file names and line counts match.

## Local verification

Node 24.22.1 and pnpm 12.8.1 used the frozen offline workspace. Vitest ran with one worker. Integration selections ran serially through the coordinator's PostgreSQL slot with real disposable PostgreSQL and Redis. Both TypeScript workspaces used the shared compiler slot. Results include repeated and overlapping selections separately.

| Selection | Result | Test duration |
| --- | --- | --- |
| Original API selection with failing assertions | 10 failed, 46 passed | 113.94 s |
| Corrected reader setup and private summary, filtered | 2 failed, 10 outside the filter | 30.46 s |
| Initial implementation with incorrect timestamp handling | Setup failed before 12 cases | 35.25 s |
| Focused signed-device tests after correction | 14 passed | 32.30 s |
| Complete tracer before web edits | 62 passed in 4 files | 93.93 s |
| Required tracer repeat before expansion | 62 passed in 4 files | 81.87 s |
| Original web selection | 14 failed, 51 passed | 4.80 s |
| First passing web selection | 65 passed in 3 files | 11.18 s |
| Additional removal and burst regressions | 2 failed, 37 passed | 3.41 s |
| Web selection after refresh correction | 65 passed in 3 files | 5.88 s |
| Final web and adjacent query consumers | 106 passed in 6 files | 6.25 s |
| Integration compatibility before the historical reader fix | 1 failed, 202 passed | 262.49 s |
| Integration compatibility after the fix | 203 passed in 17 files | 322.11 s |
| Final tracer on the eleven files | 62 passed in 4 files | 72.68 s |
| Runtime wave and Git contract producers | 585 passed in 9 files | 105.48 s |

The original API returned HTTP 200 on mismatched session and base. The first reader lacked a prerequisite device share. After establishing the share, the API still returned 200 after audience withdrawal where 404 was required. The web regression retained a file name while refreshing, omitted both revisions and described an incomplete result as empty. The extra cache cases showed a removed query staying pending and repeated invalidations losing the fresh response. Final full selections had zero skips.

The following commands identify the selections. The shared slots wrapped integration and typecheck commands.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/checkout-diff.int.test.ts apps/api/src/modules/work-session/access.int.test.ts apps/api/src/modules/work-session/visibility.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts modules/work-session/permission-templates.int.test.ts modules/agent-channel/work-session-read.int.test.ts modules/device/checkout-negotiation.int.test.ts modules/work-session/readers.int.test.ts modules/work-session/folder-edges.int.test.ts modules/work-session/settings.int.test.ts modules/device/resume.int.test.ts modules/work-session/images-dispatch.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/changes-panel.test.tsx apps/web/lib/workzone-queries.test.ts apps/web/components/work-zone/session-view.test.ts apps/web/lib/use-live-session.test.ts apps/web/lib/queries.test.ts apps/web/lib/session-visibility.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts packages/contracts/src/work-session.test.ts packages/contracts/src/project-git.test.ts apps/local-runtime/src/diff-frame.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/checkout-binding.test.ts
pnpm --workspace-concurrency 1 --filter @ocw/web --filter @ocw/api run typecheck
pnpm --filter @ocw/web run typecheck
files=(
  apps/api/src/modules/device/hub.ts
  apps/api/src/modules/work-session/bot-read.ts
  apps/api/src/modules/work-session/checkout-diff.int.test.ts
  apps/api/src/modules/work-session/routes.ts
  apps/api/src/modules/work-session/service.ts
  apps/api/src/modules/work-session/visibility.ts
  apps/web/components/work-zone/changes-panel.test.tsx
  apps/web/components/work-zone/changes-panel.tsx
  apps/web/components/work-zone/session-view.tsx
  apps/web/lib/workzone-queries.test.ts
  apps/web/lib/workzone-queries.ts
)
pnpm exec biome check "${files[@]}"
uvx --offline --from semgrep==1.178.0 semgrep scan --config .semgrep/rules.yml --error --quiet --json --metrics=off --disable-version-check --no-git-ignore --jobs=1 "${files[@]}"
```

The last two commands used the eleven paths in the file inventory. Both typechecks passed, including the final web recheck. Biome reported eleven clean files. Semgrep scanned all eleven with zero findings and zero parser errors. A named type in the web test lets the scanner parse the original import mock.

## Deviations from Plan

1. **Rule 1. Timestamp decoding.** The first implementation called a Date method on a database timestamp returned as text. The initial session command stalled. Parsing the timestamp only for a bound diff restored normal dispatch. The focused and full suites subsequently passed.
2. **Rule 1. Historical bot reads.** The existing mixed-path fixture returned no summary when the stricter contract rejected one old row. The coordinator approved `apps/api/src/modules/work-session/bot-read.ts` as the only extra source. Legacy arrays are bounded before traversal. Each file must pass the complete file schema, including both rename names. The retained summary must pass the full response schema. No unfiltered paths or totals are returned. New checkout projections remain strict. The original test was unchanged.
3. **Local execution boundary.** The isolated copy has no Git metadata. The coordinator owns shared planning records, the joined verification and all commits. No dependencies were installed and no external CI, browser, live service credentials or user repositories were used.

## Remaining gates

React server rendering checked representative 280 px and 1080 px containers at 200 percent text, wrapping, accessible control markup and keyboard scrolling affordances. The query tests executed real observers and simulated API outcomes. Actual browser layout, keyboard operation and protected visual checks remain with the coordinator. Independent mandatory DIFF_VIEW enforcement and richer comparison modes remain assigned to later phases. RUNTIME-08 remains open through 09-15 and 09-37. The exact combined tree must pass `pnpm verify` before any commit.

## Self-Check: PASSED

All eleven source and test paths are present. The source digest was recomputed and matched this summary. No implementation stubs or skipped cases were introduced.
