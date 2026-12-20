---
phase: 11-work-zone-ui
plan: "01"
status: complete
subsystem: work-zone
tags: [permissions, realtime, query-client, replay, web, desktop]
requires:
  - phase: 09
    provides: "Signed Device Link, checkout and diff projection"
  - phase: 10-worksession-core
    provides: "Current participant decisions, controlled attempts, typed terminal stream and historical reads"
provides:
  - "Per-login and per-session cancellation for the existing Work Zone detail, controls and actions"
  - "A two-participant access change on the real session page, including a delayed patch and a delayed first read"
  - "Viewer projection checks for historical, live, terminal and refusal paths"
affects: [11-02, 11-03, 11-04, 11-05, 11-06]
tech-stack:
  added: []
  patterns: [QueryClient cancellation, synchronous scope invalidation, one session stream, signed synthetic fixtures]
key-files:
  created:
    - e2e/support/work-zone-access.ts
    - e2e/tests/work-zone-access.spec.ts
  modified:
    - apps/api/src/modules/work-session/viewer-fields.int.test.ts
    - apps/web/components/work-zone/session-view.test.ts
    - apps/web/components/work-zone/session-view.tsx
    - apps/web/components/work-zone/timeline-rows.test.tsx
    - apps/web/components/work-zone/timeline-rows.tsx
    - apps/web/lib/use-live-session.test.ts
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/use-work-live.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
key-decisions:
  - "Authorize Changes only from a current detail and keep a single subscription cursor across same-session reads."
  - "Retire an access generation synchronously before a replacement query or a late callback can run."
  - "Keep generic tool rows limited to shared metadata and typed terminal bytes limited to authorized live readers."
requirements: [WZUI-03, WZUI-05, WZUI-06, WZUI-07, WZUI-08, WZUI-09, DESK-06, DESK-07]
requirements-completed: []
duration: 65min
completed: 2026-12-16
actuals:
  tokens: 31320
  tasks: 3
  commits: 0
---

# Phase 11 Plan 01 · Keep a live session through a permission change

**A reader who loses Changes can still participate in the conversation. A reader who loses the session must explicitly reopen it after access returns.**

## Behavior and trust boundaries

- The existing personal `work_session.access_changed` handler invalidates private state while preserving permitted conversation text. A replacement detail supplies `viewerCan`, `promptActions`, `viewerState`, `following` and current decisions. A missing Changes grant hides the panel, card, badge and entry point. A scratch folder keeps its separate state. The existing `ws:` subscription retains its initial cursor for the lifetime of one open session.
- A scope uses the QueryClient, organization, user, login session, Work Zone session and monotonically increasing generation. Retirement aborts dependent reads and actions and suppresses late callbacks. Signing out, replacing `/me` directly and switching back to an earlier identity all discard prior state. Full loss clears the first-prompt draft and closes the stream. A partial refresh keeps an unsent draft. A fresh personal `permission.denied` can still notify the current viewer.
- Pending decisions hide attachments, approval state, Changes, terminal output and provisional answer data. Stream positions still advance. The server retains its single audience rule and replay mapper. The generic tool row displays its name, shared summary, status and toggle. Only an authorized live subscriber receives a typed `work_session.terminal` chunk.
- The existing session route and mapper registrations in `apps/api/src/modules/work-session/index.ts` and `apps/api/src/modules/work-session/routes.ts` were reviewed and included unchanged. No new API, permission, transport, dependency, credential store or durable state was introduced.

## Test-first evidence

1. **Changes withdrawal.** The first web run failed one of 134 checks in 10.16s. The list retained the old diff grant. A narrower 7.93s run also exposed the changing subscription cursor and the unresolved first read. The fix passed 136/136 in 8.43s and 8.49s. A missing tab grant then failed one of 24 cases in 5.30s. With the explicit tab decision, 138/138 passed in 7.93s and 6.84s. Both orderings of the personal and organization notifications passed in the subsequent 140/140 run in 9.39s.
2. **Viewer replacement.** Controlled replies and direct account replacement first failed 12/154 in 9.09s and 17/160 in 8.91s as action cases were added. The next run failed 10/160 in 22.38s because pending mutation lookups still used the former keys. Using the same key for registration and cancellation restored the current viewer's sends. All 160 passed in 6.83s. A further two-client case verifies that retiring one scope preserves the other reader and a separate session. The resulting 161/161 passed in 14.88s.
3. **Renderer and server.** The expanded cards for three generic tool names rendered a historical result. The first run failed 3/26 in 1.85s. All 26 passed in 4.62s after removing the raw result path. On the unchanged API handlers, the two new signed-session checks passed with all 22 viewer cases. One holds the detail at the history cut while DIFF_VIEW changes. The other pauses an actual terminal publication, changes TERMINAL_VIEW and proves that only the remaining authorized reader receives the second chunk. The previous cursor preserves shared Markdown, thought text and approved metadata without file names, thumbnail markers, patch, command output or approval details. Unknown and removed readers receive an uninformative refusal.

## Browser controls

- The signed fixture covers a separate host, explicitly denied creator, two collaborating readers, read-only participant, departed creator, follower, approver and another tenant. It requests a real diff and first requires HTTP 409 while the reader has session and Changes permission but still lacks device use. Only the two collaborators receive the added plan-level device grant. The positive control requires an actual 200 response, a matching private summary and a visible patch.
- Coordinator runs 142 and 143 initially stopped before withdrawal because the fixture lacked that device grant. Run 145 with the corrected control exposed the intended regression on the previous product. Both widths still showed restricted UI after withdrawal at 51.144s and 51.930s. Later diagnostic runs distinguished a readable detail from its separate action list and a cancelled interception from a replacement. The final fixture counts deliveries and cancellations, releases all holds in cleanup and requires an accepted replacement page response.
- Run 152 reached a visibility update that returned HTTP 500. The integration owner corrected eligibility in 10-26 and verified those separate changes. Run 153 and its repeat 154 used the same product input. The setup, desktop and mobile cases passed twice, with 1,283 assertions in 94.046s and 1,287 in 81.070s. The final rebuilt application also passed 3/3, including setup, with 1,285 assertions in 98.116s, zero retries and cleanup exit 0.
- Desktop at 1440 × 900 uses keyboard activation and mobile at 390 × 844 uses touch. Checks include pointer interaction, a visible focus return, both color schemes with reduced motion, header axe checks, 320 CSS px reflow, 200% root text size, the held patch, explicit re-entry and no pre-subscription title or delivery. Screenshots, videos and traces stay off for this content-bearing case.

## Commands and results

Run from the workspace root with the existing workspace pins. The local runner serialized PostgreSQL and compiler admission. The coordinator supplied the isolated environment and private numeric reporter under `$R` for the browser command. Durations include any admission wait. Filtered diagnostic runs supplement the complete selections below.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts apps/web/lib/workzone-queries.test.ts apps/web/components/work-zone/session-view.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/use-live-session.test.ts apps/web/lib/use-work-live.test.ts apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/timeline-rows.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/{changes-panel,scratch-wiring,control-surface,queued-bubbles}.test.tsx apps/web/components/work-zone/{event-stream,steer,prompt-state}.test.ts apps/web/components/local-folders/folder-session-status.test.tsx apps/web/lib/use-work-live.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/{browser/work-live-panel,changes-panel,people/people,projects/projects,queued-bubbles,session-actions/archive-dialog,workspace-mcp-status}.test.tsx apps/web/components/work-zone/{event-stream,session-view,timeline-model}.test.ts apps/web/lib/new-session-start.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/agent/approvals/approvals-page.test.tsx apps/web/components/bots/work-zone-profile-section.test.tsx apps/web/components/settings/{add-chatgpt-account-dialog,device-projects-fact,devices-settings,pair-approve-dialog}.test.tsx
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{diff-access,checkout-diff}.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/viewer-fields.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/{viewer-fields,access,visibility}.int.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/{index,routes,viewer-fields.int.test}.ts apps/web/components/work-zone/{session-view.test.ts,session-view.tsx,timeline-rows.test.tsx,timeline-rows.tsx} apps/web/lib/{use-live-session.test,use-live-session,use-work-live,workzone-queries.test,workzone-queries}.ts e2e/support/work-zone-access.ts e2e/tests/work-zone-access.spec.ts
bash scripts/e2e-isolated.sh --rebuild-web --cmd 'pnpm exec playwright test --reporter="./e2e/support/keys-reporter.ts,$R/coord-826.cjs" --config=e2e/playwright.config.ts --workers=1 --retries=0 --project=desktop --project=mobile e2e/tests/work-zone-access.spec.ts'
```

| Selection | Passed | Vitest seconds | Wall seconds |
| --- | ---: | ---: | ---: |
| Tracer W on the final source | 158/158 | 12.22 | 12.82 |
| Identity W on the final source | 161/161 | 10.01 | 10.60 |
| Renderer W on the final source | 26/26 | 2.26 | 2.80 |
| Tracer callers | 141/141 | 7.31 | 7.69 |
| Work Zone callers | 260/260 | 16.62 | 17.09 |
| Settings and approval callers | 176/176 | 10.98 | 11.50 |
| Diff and checkout controls | 24/24 | 49.16 | 49.87 |
| Viewer probe | 22/22 | 106.09 | 236.94 |
| Viewer, access and visibility I | 47/47 | 108.44 | 109.25 |
| TypeScript web, E2E and API | 3/3 | — | 74.25, 18.63, 176.24 |
| Biome on all source paths | 14/14 | — | 0.43 |

The two ordering cases were initially selected alone, so 91 other cases were filtered. The three-case diagnostic filtered 133. Subsequent complete web groups ran without those filters.

## Deviations and ownership

- **Rule 1.** The fixture needed the independent device-use check and deterministic handling of superseded detail requests. The earlier visibility failure was resolved upstream in 10-26. The API eligibility correction and its test remain outside this plan's file set.
- **Rule 2.** The integration owner approved two additional existing tests, `session-view.test.ts` for explicit versus absent tab access and `timeline-rows.test.tsx` for raw result suppression with the summary, status and toggle retained.
- No required selection was skipped. The local projection deliberately has no Git metadata. The coordinator owns the joined graph, shared planning records, full `pnpm verify` on the exact combined tree and subsequent commits. This summary records the plan's scoped results. The broader requirements remain open for subsequent plans.

## Source identity

The source baseline is `graph-1025` with the separately owned 10-26 eligibility correction. Its matching two-file proof has SHA-256 `c44b09e5269787ad62a0bce4dc781586bd30e1c22ec5d85fa8208f9eec21bf85`. The 12 created or modified paths above and the two unchanged API entries form the 14-file manifest. Each sorted relative path and file body is followed by one zero byte for the source digest. This summary is excluded. Actual tokens use the ceiling of changed characters divided by four.

- Source SHA-256 `6a46f4adae568266a7570e0729d077a91d37888d5cafc377513df222bf5828ef`
- Per-file manifest SHA-256 `baa52a70425660b4e2fc493e039a3f980cb4d82245d7e556856eb68a29b36722`
- Private index of 47 checks SHA-256 `2530177ab0873c7ad5ed37e2f479565e715290e3e1a218ac3387eb7859ac8a4e`
- Tracer browser source SHA-256 `16f25f8068f14b29aa06c43e241d2ba5d375ed60f6ff774eb78ad5db3dc9f904`
- Run 153 receipt SHA-256 `dc8891d7e6fe7069ccc1a0a9fc88902f7a388b9fb9c3f2bc28d8350deb7cdd52`
- Final combined browser source SHA-256 `a4c0e2b28d9241cb7bebe49a1e27920e961d2f328de09e704bcbabc104246570`
- Final web build SHA-256 `191845674b50d9fcae4b1d7ff9fbddb7a5fd1ae798061bc451bba27f262d26f6`
- Final browser receipt SHA-256 `7c5fe5acbb9cdeaeb6346b10561922cd986b4945fa7b01fe9f05a6122108f574`

## Remaining checks

The browser checks cover the shared renderer on synthetic data. The command-output burst, file-list scenarios, native notification and editor handoff, packaged platform checks, release and physical assistive-technology review remain with their own plans. No external CI or live provider ran here.

## Self-Check: PASSED

Verified the 14 source paths and digests, the 47 local receipt hashes, all required selections and the coordinator's final browser result. Workspace package pins and lockfile match the input. No unfinished implementation or skipped required case was found.
