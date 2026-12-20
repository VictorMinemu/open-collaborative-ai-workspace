---
phase: 09-desktop-shell-and-adapter-hardening
plan: "26"
subsystem: desktop
tags: [desktop, installed-workspace, quick-chat, onboarding, local-folders]
requires:
  - phase: "09-16"
    provides: Live project and checkout selection
  - phase: "09-22"
    provides: Verified supervisor, signed pairing and local folder recovery
  - phase: "09-25"
    provides: Installed viewer isolation and package checks
provides:
  - One verified installed document for the main, chat, Files and Quick chat windows
  - Account-bound native operations and detached data access
  - API-only onboarding and ordinary package exercises using disposable accounts
affects: ["08-25", "09-28", "09-29", "09-37"]
tech-stack:
  added: []
  patterns: [private renderer partitions, typed local routes, current account binding, isolated package checks]
key-files:
  created:
    - apps/desktop/e2e/workspace-windows.e2e.ts
  modified:
    - apps/api/src/testing-desktop-viewers.ts
    - apps/desktop/e2e/chmu-agent.ts
    - apps/desktop/e2e/local-folders.e2e.ts
    - apps/desktop/e2e/quick-chat.e2e.ts
    - apps/desktop/e2e/shared-file.ts
    - apps/desktop/e2e/smoke.e2e.ts
    - apps/desktop/e2e/support/local-folders.ts
    - apps/desktop/e2e/support/mini-app.ts
    - apps/desktop/e2e/support/preview-probe.ts
    - apps/desktop/e2e/support/workspace-application.ts
    - apps/desktop/e2e/workspace-auth.e2e.ts
    - apps/desktop/e2e/workspace-routes.e2e.ts
    - apps/desktop/e2e/workspace-session.e2e.ts
    - apps/desktop/scripts/packaged-workspace.mjs
    - apps/desktop/src/main/chat-window.test.ts
    - apps/desktop/src/main/chat-window.ts
    - apps/desktop/src/main/chatgpt-loopback.test.ts
    - apps/desktop/src/main/chatgpt-loopback.ts
    - apps/desktop/src/main/enroll.test.ts
    - apps/desktop/src/main/enroll.ts
    - apps/desktop/src/main/file-window.test.ts
    - apps/desktop/src/main/file-window.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/main/mini-app-security.test.ts
    - apps/desktop/src/main/preview-origin.ts
    - apps/desktop/src/main/quick-chat-window.test.ts
    - apps/desktop/src/main/quick-chat-window.ts
    - apps/desktop/src/main/security.ts
    - apps/desktop/src/main/workspace-origin.ts
    - apps/desktop/src/main/workspace-package.test.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/src/preload/main.ts
    - apps/desktop/src/preload/quick.ts
    - apps/desktop/src/preload/workspace.ts
    - apps/desktop/src/renderer/onboarding/offline.ts
    - apps/desktop/src/shared/channels.ts
    - apps/desktop/src/shared/ipc.test.ts
    - apps/local-runtime/src/control-socket.test.ts
    - apps/local-runtime/src/singleton.ts
    - apps/web/app/providers.tsx
    - apps/web/desktop/client.test.tsx
    - apps/web/desktop/client.tsx
    - apps/web/desktop/main.tsx
    - apps/web/desktop/router.test.tsx
    - apps/web/desktop/router.tsx
    - docs/adr/0081-bundled-workspace-origin.md
    - e2e/support/local-folders.ts
    - packages/contracts/src/desktop-operations.ts
key-decisions:
  - "The public workspace URL selects a private partition and an external destination. Only the normalized API health response decides readiness."
  - "Detached views use their own renderer partitions and the current main window's authenticated network session. They cannot sign in independently."
  - "Keep the package proof entry and ordinary entry separate. Preserve the proposed status of ADR-0081."
requirements: ["DESK-01"]
requirements-completed: []
actuals:
  tokens: 50939
  tasks: 3
  commits: 0
duration: 65min
completed: "2026-12-15"
status: complete
scope: implementation
verification: pending-foreground-session
---

# Phase 9 Plan 26 · Installed workspace windows and API-only onboarding

**Desktop opens the bundled workspace in each window. Sign-out or replacement closes the previous account's detached views, clears native state and cancels work that still depends on that account.**

**The installed focus gate remains open.** The status above describes delivery of the implementation. DESK-01 and ADR-0081 A1 still require verification. The named six-case ordinary run has no complete passing receipt.

## Source and scope

- Started 2026-12-15 17:31:56 UTC on graph-0922, SHA-256 `f16cba108e98b6bf870a3947b5a3cb99e31b5ad0ec4f722209293173c6bf4e85`. The coordinator provided a non-Git source mirror. The initial 45 build inputs were frozen at 18:02 UTC with SHA-256 `8b782340071cd9ee9ad281a808e36c7ea0af7d93e3ef89ad9baf27692b57c25b`.
- The 50 changed paths above, including the proposed ADR and excluding this summary, have combined SHA-256 `521d4cd8abdd513df5434d48dfc297674f11ed6564ba34c7907d0e34b06c44d5`. Hash each sorted relative name followed by NUL, file bytes and NUL. The individual source manifest has SHA-256 `998abfb1c569eb931d495426ce84a058b1954675616c51d1f8095ffc08b93072`.
- Actuals reflect 203754 characters of unified diff divided by four, rounded up. The coordinator owns the integrated build, planning records and commits. Run `pnpm verify` against the exact combined tree before any commit.

## Tasks and decisions

1. The main entry now uses the installed window factory on first open, activation, second instance and reopen. The manifest and local protocol serve the exact document and its packaged resources. The main window checks native desktop requests. Quick chat has three checked native commands. Each chat and Files window receives only its fixed bare route and data transport. The router refuses detached parameters in ordinary links and remembered history. A private network session belongs to the verified member. No renderer or default session holds the network credentials.
2. Each actual rendering partition has its own frame, navigation and permission guards. Bind pending work to the exact sender frame, role, member and generation, including microphone consent, file selection, folder commands and sign-in callbacks. Retire attached windows, grants, folder identity and pending operations on change. Preserve the existing organization, owner and device checks for local folders. Signed smoke coverage uses a disposable owner, rejection followed by approval, protected binding and deliberate Stop.
3. Validate the public workspace address without fetching a document. Check only the normalized API's bounded JSON health response. Reject unexpected status, destination, media type, body and redirects. Keep the old configuration if readiness fails. The ordinary Quick chat scenario exercises a separate partition, a synthetic default-session decoy, sign-out, focus, workspace change, unavailable API, retry and reopening after closing the last window.

## Tests and outcomes

All local selections ran serially with the existing pins and the shared typecheck slot. Counts below overlap. No selected tests were skipped.

| Selection | Before implementation | After implementation |
| --- | --- | --- |
| Existing required unit files | 113/113 across 8 files, 3.88 s | Included in the 42-file regression |
| Installed role tracer | 11/76 failed, including chat-window.test.ts line 12, file-window.test.ts line 16 and quick-chat-window.test.ts line 16 | 134/134 across 7 files, 3.70 s. Repeated the four required files, 77/77 in 2.09 s |
| Owner attachment, routes and package runner | workspace-transport.test.ts lines 1371 and 1395, router.test.tsx line 135, ipc.test.ts lines 674 and 746, workspace-package.test.ts line 140 | 45/45 transport in 1.20 s, 126/126 desktop renderer in 3.33 s. IPC and runner in tracer and full regression |
| Retirement during native work | 2/110 failed at mini-app-security.test.ts line 152 and workspace-transport.test.ts line 1410. Additional loopback and folder checks failed at chatgpt-loopback.test.ts line 242 and workspace-transport.test.ts line 1431 | 128/128 across 6 files in 3.30 s |
| Readiness | 2/56 failed at enroll.test.ts lines 428 and 435 | 68/68 including preview-origin in 3.00 s |
| Desktop main, shared, CLI and doctor | Full regression after implementation | 806/806 across 42 files in 83.75 s |
| Web renderer, local folders and Quick chat | Full consumer check | 160/160 across 16 files in 7.59 s |
| Local folder contracts and transport | Producer and consumer check | 49/49 across 2 files in 1.13 s |

The IPC intermediate run also caught a fixture missing the top-frame flag at ipc.test.ts line 507. The final checks retain the earlier refusal assertions. I repeated the three exact task selections separately after freezing the sources. They passed 77/77 in 1.64 s, 64/64 in 1.72 s, and 56/56 in 1.85 s respectively. Package and launch tests appear separately below.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/{chat-window,file-window,quick-chat-window}.test.ts apps/desktop/src/shared/ipc.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/shared/ipc.test.ts apps/desktop/src/main/{media-permission,mini-app-security,local-folders-ipc,workspace-transport,chatgpt-loopback}.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/{enroll,quick-chat-window,preview-origin}.test.ts apps/desktop/src/shared/ipc.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop apps/web/components/local-folders apps/web/components/agent/quick-chat{,-parts}.test.tsx
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/local-folders.test.ts apps/desktop/src/main/workspace-transport.test.ts
```

- `pnpm --filter @ocw/desktop typecheck`, `@ocw/web`, `@ocw/contracts` and `@ocw/api` all passed. Elapsed times including the shared slot were 2, 8, 3 and 38 seconds respectively.
- Scoped Biome initially checked 45 files with no errors or warnings and 36 informational suggestions. Local Semgrep 1.178.0 reported no errors or findings across 46 paths. The desktop Playwright listing found all eight requested files. Listing without the package environment selects the two development mini-app checks. The isolated launcher selects the single packaged branch.

### Follow-up regressions

The standalone development exercise reached owner approval and timed out at support/local-folders.ts line 308. Its initial process exited without a control endpoint. The source-only control compiler had inherited Electron as its executable without its Node launch mode. The 10-second private launch limit is shorter than the compiler timeout of 30 seconds. The development branch now sets the single fixed Node-mode flag when running under Electron and preserves the compiler's minimal environment. The reviewed helper in a packaged build is unchanged.

The first ordinary package stopped at numeric stage 4 during window setup. A fixture reproduced a faulty assumption that Chromium lists every custom-scheme module in Resource Timing. The harness now verifies the exact navigation and live module, mounted app, active package stylesheets and all reported executable resources. Numeric setup stages identify the failure boundary without forwarding errors or private values.

- `pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/control-socket.test.ts -t "development helper compiler"` failed for the synthetic Electron case at line 105, then passed both Node and Electron cases in 1.20 s. The name filter excluded 32 unrelated cases.
- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-package.test.ts -t "counts installed modules"` initially encountered a missing fixture clock. Once corrected, the new check failed at line 177 against workspace-application.ts line 82, then passed in 924 ms. The name filter excluded five unrelated cases.
- The second candidate has 47 build inputs with aggregate SHA-256 `7c05be32703dba70934cdb2ada95e6e24e4caea5cf4933b006227bc63f0a8746`. Desktop and local-runtime typechecks each passed in 4 s. Scoped Biome checked 47 files with no errors or warnings. Semgrep found no errors or findings across 48 paths.

The coordinator confirmed the complete control-socket suite passed 34/34 with zero skips. The second development smoke cleared pairing and daemon readiness. It reached the installed login and reported only the script check failed. The second ordinary build reported the same four numeric checks, `[1, 0, 1, 1]`.

The shared `next-themes` 0.4.6 provider always emits a server bootstrap tag. Its installed README and declaration document `scriptProps`. The installed client passes a fixed marker and inert MIME type when the typed configuration selects the exact installed origin. Web keeps the original nonce and bootstrap. The package assertion requires exactly one local executable module and the expected inert item with no source. The fixture also rejects changed type, source, marker, stylesheet, navigation and extra scripts. No renderer payload or origin is logged.

- `pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/client.test.tsx` failed at client.test.tsx line 40 then passed 2/2. The full renderer selection passed 161/161 in 7.83 s.
- The package test reproduced the previous script check at workspace-package.test.ts line 188 and workspace-application.ts line 100. The complete file passed 6/6 in 1.79 s.
- Build 3 has 49 inputs, SHA-256 `46cbb2e7498b2b6a1e9a19b527cc897ee7726734cc80ed9fa810de1c2c424fad`. Desktop and web typechecks passed in 3 s and 8 s. Biome checked 49 files with 37 informational suggestions, no warnings or errors. Semgrep scanned 50 paths with no errors or matches.

The third development run completed the four synthetic captures, deliberate Stop, process and owner checks. Its finalizer then called Playwright's disposed Electron handle. The smoke runner now captures the process at launch and shares a single pending close. It skips teardown commands after acknowledged shutdown and handles an interrupted or already exited child. The third ordinary package cleared all four resource checks and reached the combined window activation and Files step. The next exercise checks each activation separately, verifies all four original windows and opens the Files page before selecting the saved item.

- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-package.test.ts -t "retains the launched process"` failed at line 240 and then passed in 674 ms. The filter excluded six other cases. The complete file passed 7/7 in 1.47 s.
- Build 4 has 49 inputs, SHA-256 `4294b56349fa284d289a79444a0f5a9c1fb87263e1af4c3736535f97fa213c7f`. Desktop typecheck passed in 2 s. The Biome and Semgrep results match build 3.

The fourth ordinary group stopped at the main-window focus check. A diagnostic build confirmed all four original pages and native windows were still present. Both the original Playwright window and the main partition showed a visible window. Electron reported no focused window. An experimental request for macOS activation on explicit menu commands had no effect. A read-only host observation confirmed a locked console with an inactive, sleeping display. All production changes from that experiment were removed. The final checks retain the original focus requirement and also require the focused native window to match the original partition.

- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/quick-chat-window.test.ts` initially failed at lines 39 and 92, then the required tracer selection passed 78/78 in 1.47 s. The exact Task 3 selection passed 57/57 in 1.80 s. The package checks passed 7/7 in 1.48 s.
- The superseded build 5 used 49 inputs, SHA-256 `22f8b2e6308467ac84f26a897623ba736245a51cae5de9e7151497b28b1da7ef`. Desktop typecheck passed in 2 s. The Biome and Semgrep results match build 4.

The ordinary package must acquire real operating-system focus. Calling `MenuItem.click` exercises the actual installed command but does not reproduce a physical menu selection activating the application. The packaged suite now obtains a coarse console observation only after an actual focus failure. Field 26 of these two cases reports 2 when active or idle, 3 when locked and 4 when unknown or inaccessible. All paths preserve the original failed assertion. Other journeys require no idle observation.

- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-package.test.ts -t "uses an idle observation"` initially failed at line 300 then passed in 752 ms. The filter excluded seven other cases. The whole file passed 8/8 in 1.77 s. Task 1 and Task 3 passed 77/77 in 1.53 s and 56/56 in 1.71 s.
- Build 6 has 49 inputs, SHA-256 `a2ae2c100dcfa32f252640bddef535aafaedea72012ac68c55a57977c3f68d91`. All production code matched build 4. Desktop typecheck passed in 3 s. Biome and Semgrep matched build 4.

The separate ordinary routes check passed the 1,200 px layout then failed entering the 390 px layout. The initial primary window used a 900 px minimum width. The earlier proof entry had no such constraint. The main window now keeps the original 1,360 × 880 initial size but supports a 360 px minimum like chat and Files. The test checks the native minimum as well as the exact rendered width, light and dark modes, reduced motion, keyboard focus and 200 percent text.

- Build 7 has 49 inputs with SHA-256 `26c3b0b88f038e7084f8238278bd10a83e8d4a4552b38d2d2ae6c475af832954`. Only the ordinary initial window options and the route check changed after build 6. The first desktop typecheck caught an unchecked index at workspace-routes.e2e.ts line 169. It passed after treating an absent native minimum as failure, in 2 s.
- `pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/{workspace-package,workspace-origin}.test.ts` passed 15/15 in 2.18 s. The exact tracer selection passed 77/77 in 1.70 s. Biome checked 49 files, with 37 informational suggestions and no warnings or errors. Local Semgrep 1.178.0 checked 50 paths without errors or findings. The Playwright listing found nine development cases in all eight requested files.

## Installed and development evidence

```sh
pnpm --filter @ocw/desktop test:smoke
node apps/desktop/scripts/packaged-workspace.mjs --ordinary workspace-windows.e2e.ts quick-chat.e2e.ts workspace-auth.e2e.ts workspace-session.e2e.ts workspace-routes.e2e.ts workspace-viewers.e2e.ts
node apps/desktop/scripts/packaged-workspace.mjs --ordinary mini-app.e2e.ts
```

The coordinator owns the machine lock. The two ordinary commands require separate fresh builds with the reviewed archive inputs and disposable PostgreSQL, Redis and Garage. The web listener rejects requests. The fixture uses an unregistered shortcut, short temporary paths and a mock macOS keychain. Private reporting retains numeric results only. The previous 09-25 proof-entry outcomes stay separate in ADR-0081.

The coordinator's fourth development smoke on macOS arm64 passed 1/1 in 28.8 seconds, 31 seconds wall time. It used Electron 44.4.5 and the approved Git 2.56.1, exercised both denial and owner approval in a disposable workspace and retained four protected captures. The smoke verified that deliberate Stop removed the runtime and its ownership record, then finished cleanup without querying a disposed Electron handle.

The coordinator separately passed the packaged mini-app scenario 1/1 on build 4 in 25,638 ms, 45 seconds wall time.

A separate diagnostic run using build 5 passed authentication 1/1 in 16,892 ms and session 1/1 in 18,604 ms before the compact route check failed. This run cannot qualify the final build. Build 6 passed the standalone Files viewer 1/1 in 19,713 ms.

The coordinator's independent build 7 group passed 4/4. The command used one ordinary package and four isolated profiles.

```sh
node apps/desktop/scripts/packaged-workspace.mjs --ordinary workspace-routes.e2e.ts workspace-auth.e2e.ts workspace-session.e2e.ts workspace-viewers.e2e.ts
```

| Build 7 ordinary case | Result | Duration |
| --- | --- | --- |
| Workspace routes and resources, including 390 px and 1,200 px | 1/1 | 19,456 ms |
| Authentication and socket renewal | 1/1 | 16,405 ms |
| Authenticated session with project and conversation controls | 1/1 | 18,936 ms |
| Files, live HTML withdrawal and local PDF | 1/1 | 15,596 ms |

The separate build 7 mini-app package passed 1/1 in 26.9 seconds. It exercised the handshake, version change, revoked grant and clean relaunch. The independent development smoke passed 1/1 in 30.6 seconds with all four expected protected captures. The foreground checks remain open.

## Deviations from Plan

- **Rule 2, current member checks.** The planned files alone could not bind a detached renderer to the current member. Added a narrow local route delivery mechanism, main-owned network attachment and current-frame authorization in the window factory, transport, preloads and installed web client. Extended the existing installed operation list with typed member-only folder operations. No new server route or persistent credential.
- **Rule 1, stale fixture assumptions.** Adapted the ordinary launcher, synthetic viewer setup, paired folder harness and existing smoke consumers to the installed document. The enrollment test uses signed review and the existing supervisor. The ordinary Quick chat test exercises the shared Runtime/tray command and tray-resident window lifetime. It never intercepts the Tray implementation.
- **Rule 1, development launcher.** The local-runtime control compiler and its isolated fixture are the only additional source files needed for the development launch correction. The development mode is selected from the current executable. No credential, arbitrary flag or path is forwarded.
- **Rule 2, executable inventory.** Added an inert theme bootstrap only in the installed shell and corrected the accounting test without permitting inline execution or changing the browser provider policy.
- No new dependency, remote provider, remote build or live identity was used. No independent Git or shared planning writes were made.

## Open qualifications

- ADR-0081 remains proposed. Native Windows and Linux qualification, production credential stores, release signing, physical tray interaction, global shortcut registration and real microphone prompts are separate checks. Mocked OS decisions establish only the application behavior.
- The protected CHMU private export journey retains its existing assertions and restrictions. An installed export requires a separate approved transport. No raw form submission, receipt or unsupported route was added.
- The older standalone mini-app development journey still expects a remote document and its own HTML replacement server. Its migration is separate from the ordinary and proof-entry packaged scenarios.
- The coordinator tracks the outstanding combined verification, defect register and platform checks. No implementation placeholder was introduced.
- An interactive desktop with an awake display is required for focus verification. The macOS session was locked with a sleeping display during the diagnostic checks. The four-window exercise retained all four original pages and native windows. The main window remained visible, but neither its handle nor its verified partition reported native focus at step 111. Quick chat on build 6 also stopped at the focus check in step 8. Electron classified the system as active or idle there. That observation does not prove foreground access. No display was woken and no host settings or session state were changed.
- Repeat both focus-dependent tests within the full ordinary six-case command. Require the original primary and popup to acquire focus, the live loss of the same file in both views, sign-out, workspace replacement and offline retry. The independent successes do not replace this gate.

## Self-Check: PASSED

All listed files exist and match the per-file manifest. The aggregate digest and summary metadata were checked independently. This source mirror has no task commits. The self-check covers the source and recorded evidence only.
