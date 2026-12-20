---
phase: 11-work-zone-ui
plan: "17"
status: complete
subsystem: work-zone
tags: [work-zone, session-files, desktop, accessibility, editor]
requires:
  - phase: 11-15
    provides: "Shared panel selection and viewer-specific cache clearing"
  - phase: 11-16
    provides: "Host-file authority and private queued selections"
provides:
  - "Bounded search and exact validation in the authorized Files panel"
  - "A main-process transport for individual editor checks and open requests"
affects: [11-18, 11-19, session-panels, desktop]
tech-stack:
  added: []
  patterns: [Single current lookup, synchronous invalidation, one-use editor intents]
key-files:
  created:
    - apps/web/components/work-zone/files-panel.test.tsx
    - apps/web/components/work-zone/files-panel.tsx
    - apps/web/lib/work-session-files.test.ts
    - apps/web/lib/work-session-files.ts
  modified:
    - apps/api/src/modules/work-session/session-editor.int.test.ts
    - apps/desktop/src/main/control-client.test.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/src/shared/channels.ts
    - apps/web/components/work-zone/session-panels.tsx
    - apps/web/lib/use-live-session.ts
    - apps/web/lib/workzone-queries.test.ts
    - apps/web/lib/workzone-queries.ts
    - e2e/tests/work-zone-panels.spec.ts
key-decisions:
  - "Clear private choices and queued references before a replacement read can reuse them."
  - "Reserve the editor channel and keep the transport in the main process until 11-19 connects the trusted caller."
requirements: [WZUI-06, WZUI-08, DESK-07]
requirements-completed: []
duration: 21min
completed: 2026-12-16
actuals:
  tokens: 24084
  tasks: 3
  commits: 0
---

# Phase 11 Plan 17 · Find checkout files and protect desktop editor requests

**The Files panel searches the signed host and clears superseded results. Desktop can validate a fresh editor intent in the main process. The renderer connection is reserved for 11-19.**

## Behavior and trust boundaries

- The existing session panel selector hosts Files. A debounced lookup has one current request, bounded signed results, expiry and exact validation against the active checkout. The panel renders inert relative names. A browse-only grant never enables a prompt attachment. File contents, public links and persistent inventory stay outside this flow.
- Viewer, project, permission, session, checkout and device changes retire earlier selections. Disconnect, revocation and stale partial reads cannot repopulate private choices. The query module and its test join the seven planned web paths to clear file authority and queued references synchronously while keeping ordinary text and editor drafts.
- The main transport checks the primary window, trusted top frame, viewer, protected session partition, pairing and current selection. It revalidates the exact file, then sends a fresh private intent through the existing lookup route. VS Code and Cursor availability and opening require separate operations. Each control exchange rechecks authority. The only returned values are available, opened or unavailable. The reserved channel has no new preload or IPC handler in this plan.

## Test-first evidence and deviations

1. The selector failed its first case in 4.068s. Component collection lacked the lookup module in 1.623s. The implemented panel passed 3/3 in 4.000s and 3.455s. The signed host integration passed 7/7 in 91.334s and 116.013s.
2. Stale selection checks failed 11/132 in 6.310s and 13/133 in 5.364s after adding queue checks. One of 133 still failed in 6.975s. The test now observes the immediate purge before yielding and the replacement read after its scheduled microtask. The selection passed 133/133 in 8.513s. Expiry and rename failed 2/22 in 4.495s. Clearing held and renamed choices restored 22/22 in 3.618s. All 262 cases across 11 web files passed in 11.653s. File authority passed 2/2 in 121.128s.
3. Missing editor transport failed 1/82 in 2.31s. The first implementation passed 90/90 in 2.42s. Control authority outlived selection in 1/91 cases in 2.74s. Reserializing a public search changed the expected byte order in 1/91 cases in 3.27s. Preserving the validated body and guarding each control leg restored 91/91 in 2.39s. Origin, security and IPC passed 53/53 in 2.49s. Signed editor and prompt origin passed 17/17 in 31.30s and 37.86s. The final three groups cover 161 tests without counting repeats.

An intermediate web formatting pass failed in 0.853s. The five-path check passed in 0.304s after formatting. The web compiler first rejected a widened fixture capability in 9.988s. The literal capability restored web types in 1.273s. E2E types passed in 3.624s and Biome checked nine files in 0.253s. Desktop and API types passed in 3s and 46s. Biome checked five desktop and integration paths in 0.105s with 13 existing style suggestions.

## Signed browser profiles

Collection found eight initial panel cases, then twelve panel and access cases across both widths without setup. Counts below include setup.

| Run | Selection | Passed | Assertions on successful runs | Seconds |
| --- | --- | ---: | ---: | ---: |
| 200 | Initial panels | 9/9 | 890 | 106.416 |
| 202 | Interrupted combined run | 11/13 | — | 173.369 |
| 203 | Panels before focus correction | 10/11 | — | 142.612 |
| 204 | Access only | 3/3 | 1,281 | 65.987 |
| 205 | Corrected panels only | 11/11 | 1,207 | 140.424 |

Run 201 ended with nonzero relay, browser and teardown statuses and no numeric case receipt. Infrastructure interrupted run 202 with two mobile panel failures. Neither attempt establishes a successful combined run. Run 203 exposed a desktop focus race. The revised panel spec waits for the current Activity tab to own focus after the dock remounts before sending a key.

Run 204 used the earlier web version. Both source records for run 205 match the corrected graph. The nine web files include that final spec plus eight unchanged preparation paths. Runs 200, 204 and 205 had zero retries and clean relay, browser and teardown exits. The later combined source graph below also contains the five desktop files. These browser results cover the web profiles only.

## Desktop verification boundary

The Electron transport fixture used a mocked control client. A separate authenticated temporary control socket used synthetic management and a launch spy. A successful availability receipt could not authorize opening. These layers do not demonstrate a native application launch or trusted renderer activation.

## Reproduction commands

Run from the workspace root. The commands omit private scheduling, reporter and output settings. Each selection can overlap earlier ones.

```bash
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/work-zone/files-panel.test.tsx
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/host-files.int.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/work-session-files.test.ts apps/web/components/work-zone/files-panel.test.tsx
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/work-session-files.test.ts apps/web/components/work-zone/files-panel.test.tsx apps/web/lib/workzone-queries.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/work-session-files.test.ts apps/web/components/work-zone/files-panel.test.tsx apps/web/lib/workzone-queries.test.ts apps/web/lib/use-live-session.test.ts apps/web/components/work-zone/activity-panel.test.tsx apps/web/components/work-zone/changes-panel.test.tsx apps/web/components/work-zone/queue-panel.test.tsx apps/web/components/work-zone/session-panels.test.tsx apps/web/components/work-zone/session-usage.test.tsx apps/web/components/work-zone/session-view.test.ts apps/web/components/work-zone/terminal-output.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/file-authority.int.test.ts
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec biome check apps/web/components/work-zone/files-panel.test.tsx apps/web/components/work-zone/files-panel.tsx apps/web/components/work-zone/session-panels.tsx apps/web/lib/use-live-session.ts apps/web/lib/work-session-files.test.ts apps/web/lib/work-session-files.ts apps/web/lib/workzone-queries.test.ts apps/web/lib/workzone-queries.ts e2e/tests/work-zone-panels.spec.ts
pnpm exec playwright test --config e2e/playwright.config.ts --list --no-deps --reporter=list --project=desktop --project=mobile e2e/tests/work-zone-panels.spec.ts e2e/tests/work-zone-access.spec.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/control-client.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/session-editor.int.test.ts apps/api/src/modules/device/prompt-origin.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-origin.test.ts apps/desktop/src/main/security.test.ts apps/desktop/src/shared/ipc.test.ts
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/session-editor.int.test.ts apps/desktop/src/main/control-client.test.ts apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/workspace-transport.ts apps/desktop/src/shared/channels.ts
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-panels.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
bash scripts/e2e-isolated.sh --rebuild-web e2e/tests/work-zone-access.spec.ts --workers=1 --retries=0 --project=desktop --project=mobile
```

## Source identity

The baseline graph starts at revision `7c18af89e33f1554273d541225fdecd373d4eaea`. The 14 paths above are compared with the joined 11-15 and 11-16 graph. The source digest hashes each sorted relative path, a zero byte, the file bytes and a zero byte. The unified diff spans 96,334 characters. The estimate rounds up after dividing by four and excludes this summary. Duration covers the rounded span of preparation receipts from 20:28:52 to 20:49:42 UTC, including waits. Later coordinator checks fall outside that measure.

- Existing inputs SHA-256 `a173a5efb9922527fcd72ff018c2cae08eb3ba514d6465aa0f0361150ca6d916`
- Source SHA-256 `6506960684a618711fdc9280297cccdbafb9417062e8446e631c64ac4be53431`
- Per-file manifest SHA-256 `4bff757d53170b22c4d752f1dda6631db0567a5bba670e2739b89a7f12f6bb4c`
- Baseline graph SHA-256 `7383965473fccdfb1baaa0c7c0809d077a440be2a91d83c95b1af5cad0f3e799`
- Combined source graph SHA-256 `30300ff7098892f107a9b7f66b2f413a843ebd9cea14f6bd13ab123c718b1f60`
- Web preparation check index SHA-256 `c3be18fabe41c2ffb9bf6bfa5d7558c08bf1f9b2e7314d51b36e0d03ec624222`
- Web receipt manifest SHA-256 `ff53f5c4913244b851e0d42210bee24b9245cb5b0aa3efa06b8802afd2acfbbf`
- Desktop preparation check index SHA-256 `3409855db75dda9163fbf43b75a2eb7ab66fa9dead114751fbc55b9bedda58c6`
- Run 205 web source graph SHA-256 `d5febe6026e0982968bcbac708d49e799fdbfbf2cd645d07437ee8d2d6c07111`
- Run 200 numeric receipt SHA-256 `aa91e86a6247682f63fac8cae5475e8dd04ffcdbf150ec02405b0ced2c2a1475`
- Run 204 numeric receipt SHA-256 `dd7f19d91abb405c1550dac96072077dc64c607be3f72aef08b0e26ff96aba8d`
- Run 205 numeric receipt SHA-256 `08e48277785bc18cc646301ffe2d25241660f4f37718b434707a5a9a2771cd2c`

## Remaining checks

11-19 must attach the trusted primary caller and require fresh activation for each open. Installed desktop and physical editor checks remain separate. The combined tree still requires local `pnpm verify` before any commit. Requirements and phase acceptance remain open.

## Self-Check: PASSED

Verified all 14 source hashes and the aggregate against the combined source graph. Matched 28 web checks and 61 receipt entries, 14 desktop check records and the separate signed browser outcomes. Confirmed both recorded source digests for run 205.
