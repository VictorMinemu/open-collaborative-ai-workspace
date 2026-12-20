---
phase: 12-artifacts-chat-work-zone-and-mvp-2-acceptance
plan: "30"
subsystem: desktop
status: in_progress
tags: [work-zone, artifacts, desktop, transfer]
requires:
  - phase: 12-26
    provides: Reviewed chat admission and source card references
  - phase: 12-27
    provides: File permission and redemption decisions
provides:
  - Installed launch, confirmation, Follow and navigation operations
  - Controlled artifact preview and native saving bound to the current viewer
affects: [12-31, 12-32, 12-33, 12-34]
requirements: [ART-01, ART-02, ART-04, ART-05, ART-06]
requirements-completed: []
tech-stack:
  added: []
  patterns: [document-bound operations, checked transfer handles]
key-files:
  created: []
  modified:
    - apps/api/src/modules/work-session/chat-launch.int.test.ts
    - apps/desktop/e2e/artifact-workspace.e2e.ts
    - apps/desktop/src/main/workspace-transfer.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/web/desktop/client.test.tsx
    - apps/web/desktop/client.tsx
    - apps/web/desktop/operations.tsx
    - apps/web/desktop/resources.test.tsx
    - e2e/support/artifact-desktop.test.ts
    - e2e/support/artifact-desktop.ts
    - packages/contracts/src/desktop-operations.test.ts
    - packages/contracts/src/desktop-operations.ts
duration: 28min
updated: 2026-12-17
actuals:
  tokens: 33070
  tasks: 2
  commits: 0
---

# Phase 12 Plan 30 — Work Zone files and chat launches in the installed app

The operation registry accepts explicit launch reviews, confirmations, audience checks and card actions. The primary window keeps short-lived references for the active document and viewer. It checks the session and destination before opening a source, retires references after a login change and keeps review text out of the cache. Paired devices still require the supervised challenge.

Main issues the private link and returns up to 4,096 bytes of checked text for preview. For a download, it verifies the current version, grant, size and user selection, then writes a private temporary file. Before publishing the file it checks access again with the original link. The operation refuses redirects and a destination that another process has created. The test covers a stalled dialog, a changed destination, cancellation, window closure and a second window attempting to use the handle.

## Reproduction and checks

The first installed launch reached a registry refusal before the domain response. Three renderer cases and seven main-process cases failed. A separate test caught a concurrent refresh overwriting a reservation. The file transfer regressions initially failed three web cases and nine desktop and contract cases. A cancellation in a second window acknowledges the unknown handle without making a request. Its read and save attempts fail and the original owner can still use the handle.

The preparation used 7,217 input files at SHA-256 `879e11e3e05dc7e65c803783e4c04b122fe87b8ce65859fca85b086fd3da0539`. The 13 final files have aggregate SHA-256 `dff7c3ea1f21245bc41223051550805a3f27beb17aef6928cc1fbf4fb1550aa3`. The hash covers each sorted relative path, NUL, the file's bytes and NUL. The run lasted from 16:10:16 to 16:37:42 UTC on 17 December. The final groups passed 139 unit tests in 10.16 s, 39 web tests in 3.22 s and 51 integration tests in 87.74 s. The overlapping launch checks passed 91 main-process and ten renderer tests. Four typechecks passed. Biome reported informational suggestions on the selected files, with zero errors or warnings.

```sh
pnpm exec tsc --noEmit -p apps/web/tsconfig.json
pnpm exec tsc --noEmit -p e2e/tsconfig.json
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
pnpm exec tsc --noEmit -p apps/api/tsconfig.json
pnpm exec biome check apps/api/src/modules/work-session/chat-launch.int.test.ts apps/desktop/e2e/artifact-workspace.e2e.ts apps/desktop/src/main/workspace-transfer.ts apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/workspace-transport.ts apps/web/desktop/client.test.tsx apps/web/desktop/client.tsx apps/web/desktop/operations.tsx apps/web/desktop/resources.test.tsx e2e/support/artifact-desktop.test.ts e2e/support/artifact-desktop.ts packages/contracts/src/desktop-operations.test.ts packages/contracts/src/desktop-operations.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/client.test.tsx apps/web/desktop/conversations.test.tsx
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/workspace-origin.test.ts packages/contracts/src/desktop-operations.test.ts packages/contracts/src/work-launch.test.ts e2e/support/artifact-desktop.test.ts e2e/support/artifact-proof.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/client.test.tsx apps/web/desktop/conversations.test.tsx apps/web/desktop/resources.test.tsx
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/work-session/chat-launch.int.test.ts apps/api/src/desktop-origin.int.test.ts apps/api/src/modules/work-session/artifact-routes.int.test.ts apps/api/src/modules/work-session/artifact-access.int.test.ts apps/api/src/modules/work-session/artifact-links.int.test.ts apps/api/src/modules/work-session/artifact-redemption.int.test.ts
```

## Integration

The first joint production build reported 42 metadata errors because reading a file loaded the desktop router and its server pages in a web client. A focused regression reproduced that import. The shared reader now loads `apps/web/desktop/artifact-transfer.ts` directly. The transfer and file reader suites passed 57 cases after that change and the production web build succeeded. The original 13-file hash describes the phase input before this integration fix.

The Electron scenario uses a recording peer, controlled dialog choices, independent accounts and an actual saved-file digest. Its execution, installed accessibility review and the complete local verification remain separate checks. No signing, publication or remote CI was requested.
