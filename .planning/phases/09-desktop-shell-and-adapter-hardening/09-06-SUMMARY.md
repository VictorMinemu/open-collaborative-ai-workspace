---
phase: 09-desktop-shell-and-adapter-hardening
plan: "06"
subsystem: desktop
tags: [electron, renderer, sign-in, packaging]
requires:
  - phase: "09-01"
    provides: Single checkout execution
  - phase: "09-04"
    provides: Bundled native checkout helper
provides:
  - A shared sign-in view served by an isolated installed origin
  - Separate proof and ordinary directory packages with checked inventories
affects: ["09-07", "09-11", "09-17"]
requirements-completed: []
completed: 2026-12-15
---

# 09-06 · Installed sign-in

The web client supplies the layout, login view, theme and query providers. An offline Vite build uses the reviewed workspace tools. The desktop loads a bounded, hash-checked asset set under `ocw-app://workspace/login`. The private session rejects foreign documents, frames, downloads, permission requests and popups. This entry uses an in-memory partition per server and no preload.

The three test-first checks failed on the missing client, origin and package checker. The first packaged runs also showed two browser behaviors. Resource timing can omit local custom-scheme loads, and a trusted main-process navigation bypasses the renderer navigation event. The suite verifies the loaded module, stylesheet and rendered form, observes actual link cancellation, forces a separate denied load from main, checks the inert error page and returns to the local form. Both the executable and the final archive are checked for the correct entry. A test-only type import removed a Semgrep parse error.

## Local results

The base commit was `4cd8c086e1424fed89e8b11987537f70316bade8`. The 19-path plan digest was `724ee05e9748c8fe840f1ea31f85a4b777174773570b910e370c97592fe8a7b1`. The macOS arm64 proof used a frozen integrated dependency graph. The final package source digest was `cb0dc7522f81c17ca4a73448b37bf850eea4676edc9eed668e24aaff12146f31`. Test receipts contain hashes only.

- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/{workspace-origin,mini-app-security,workspace-package}.test.ts apps/desktop/src/shared/ipc.test.ts` passed 45 checks in 669 ms.
- `pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/client.test.tsx apps/web/lib/api.test.ts` passed seven checks in 1.71 s. Both workspace typechecks passed. Biome checked 16 sources and reported one inherited style suggestion. Pinned Semgrep 1.178.0 scanned all 16 without diagnostics or findings.
- `node apps/desktop/scripts/packaged-workspace.mjs --proof-entry workspace-origin.e2e.ts` built, verified and launched the exact private directory package in a 25 s run. Its one Electron test passed in 3.5 s. No tests were skipped or retried. The archive SHA-256 was `85703db80eb91270afcb1eaf23cec049e6609e01b35cdfde8ab9241df2ffde85`.
- `node apps/desktop/scripts/packaged-workspace.mjs --ordinary --inspect-only` independently built and inspected a fresh ordinary package in 23 s. It contained no proof entry. Archive SHA-256 was `354ce61d0fa757f96fba8bceab00c0cc062b70178b10e7d33ec875203c100345`. The later type-only test change left the proof archive identical. Inspection counts as zero UI tests.

## Changed paths

- `apps/desktop/scripts/{build.mjs,package.mjs,packaged-workspace.mjs,workspace-artifact.ts}`, `apps/desktop/vite.workspace.mjs`, `apps/desktop/electron-builder.yml`
- `apps/desktop/src/renderer/workspace/index.html`, `apps/desktop/src/main/{index.ts,workspace-origin.ts,workspace-origin.test.ts,workspace-package.test.ts}`
- `apps/web/desktop/{client.tsx,client.test.tsx,main.tsx,navigation.tsx}`
- `apps/desktop/e2e/workspace-origin.e2e.ts`, `apps/desktop/e2e/support/{workspace-application.ts,workspace-proof.ts}`
- [Proposed ADR-0081](../../../docs/adr/0081-bundled-workspace-origin.md)

## Scope

The test supplies synthetic API status. Assumption A1 remains open for real authenticated requests, logout, renewal, sockets, embedded views and the other platforms. The normal main window keeps its existing loader pending cutover. No release, signing service, notarization, provider traffic or external CI was requested. A real release must pass the same entry check in its own archive.

