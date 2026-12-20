---
phase: 11-work-zone-ui
plan: "19"
status: in_progress
subsystem: work-zone
tags: [editor, desktop, device-link, access]
requires:
  - phase: 11-08
    provides: "The authorized Changes panel"
  - phase: 11-14
    provides: "Primary and secondary window checks"
  - phase: 11-17
    provides: "A selection bound to the current checkout"
provides:
  - "Primary-window eligibility and editor actions for a checked selection"
  - "Revocation and replacement tests across the renderer and desktop boundary"
affects: [11-20, 12-30]
tech-stack:
  added: []
  patterns: [Current foreground presence, per-action identity, checked local selection]
key-files:
  created:
    - apps/desktop/e2e/support/work-zone-editor-daemon.mjs
    - apps/desktop/e2e/work-zone-editor.ts
    - apps/desktop/src/main/session-editor.test.ts
    - apps/desktop/src/main/session-editor.ts
    - apps/web/components/work-zone/open-in-editor.tsx
  modified:
    - apps/desktop/e2e/smoke.e2e.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/main/workspace-origin.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/src/preload/main.ts
    - apps/desktop/src/shared/desktop-api.d.ts
    - apps/desktop/src/shared/ipc.test.ts
    - apps/desktop/src/shared/ipc.ts
    - apps/local-runtime/scripts/build-bundle.mjs
    - apps/local-runtime/src/bundle.test.ts
    - apps/web/components/work-zone/changes-panel.test.tsx
    - apps/web/components/work-zone/changes-panel.tsx
    - apps/web/components/work-zone/files-panel.test.tsx
    - apps/web/components/work-zone/files-panel.tsx
    - apps/web/components/work-zone/session-panels.tsx
    - apps/web/lib/desktop.ts
requirements: [DESK-07, WZUI-06]
requirements-completed: []
---

# Phase 11 Plan 19 · Open a selection on its executing desktop

The primary window can request eligibility for Visual Studio Code stable or Cursor on the attached host. A separate user gesture requests one launch. Both requests use the current workspace, session, checkout generation and opaque file handle. The approved local process resolves the path. The renderer cannot choose an executable, protocol handler, address or arbitrary command. The desktop keeps its user, navigation and lifetime checks through the claim and receipt.

Files and Changes share one action. Each asks for a fresh authorized selection. The control disappears when the current host, user or authority changes. Secondary windows retain their smaller bridge. [ADR-0093](../../../docs/adr/0093-work-zone-host-editor.md) describes the outstanding native qualification.

## Test-first record

| Step | First observation | Local result |
| --- | --- | --- |
| Main process | The handler was missing. The three existing suites passed 98 checks. A partial attachment fixture later failed type checking. | The corrected selection passed 109 unit tests and 12 isolated API tests. A repeat passed both selections. |
| Preload | Five of 55 checks failed on the missing primary method. | All 55 passed. The combined desktop selection passed 160. Desktop and web types passed. |
| Panel and daemon | The first web selection failed two checks. A separate selection replacement test found an obsolete target. The launch-spy bundle check failed on the ordinary build. | The revised panel passed 27 focused and 117 adjacent checks. The unit selection passed 24. The bundle test passed with the dedicated disposable build entry. |
| Primary presence | The second live desktop run showed Changes but no Files tab. The installed transport rejected a valid foreground activity event, causing the client to drop its live session. | The transport now accepts a strictly parsed event only for an acknowledged foreground subscription on that primary connection. The focused transport selection passed 72 checks. Adjacent runs passed 208 unit and 156 web checks. |

Counts above overlap. The source manifest of 22 relative paths has digest `8de19daf32d3a4fd2606083a6e9df44aef19832cd7b5cd531492007472a40e56`. The final focused Electron attempt used source digest `d302ae51fdc7d4cabbebe9c330e2bac29e951a88adc1e5bc114319c63e6fbc67`. Per-command records, app profiles and any local diagnostics remain outside the repository.

## Remaining observations

The signed synthetic device and the real Electron renderer reached the two eligible choices after the presence correction. The locked macOS session did not grant the window keyboard focus. The launch spy counted zero calls. The retry explicitly waiting for foreground focus stopped at the focus check. Keep this result open.

Repeat `pnpm --filter @ocw/desktop test:smoke` with the same isolated services in an interactive desktop session. Require one matching launch per deliberate action and no launch for stale, revoked or detached requests. The test-only launcher and the ordinary runtime use separate build paths. A successful spy check cannot qualify a registered native application.

The normal package leaves both destinations unavailable until the host supplies a verified registration. Record macOS, Windows and Linux separately for each editor, including replacement and cancellation while a request is pending. The six editor and OS combinations and the combined verification remain open.
