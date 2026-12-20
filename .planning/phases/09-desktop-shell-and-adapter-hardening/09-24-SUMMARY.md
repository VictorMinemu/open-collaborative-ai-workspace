---
phase: 09-desktop-shell-and-adapter-hardening
plan: "24"
subsystem: desktop
tags: [electron, navigation, assets, transfers, vite]
requires:
  - phase: "09-11"
    provides: Isolated authenticated transport and viewer-bound IPC
  - phase: "09-17"
    provides: Desktop runtime lifecycle controls
  - phase: "09-23"
    provides: Shared client layouts, private history and a protected packaged session test
provides:
  - Installed route bindings checked against the full web page inventory
  - A checked inventory of local CSS, icon, emoji, PDF worker, fonts and decoder resources
  - Typed, cancellable byte transfers and native save decisions for reviewed operations
affects: ["DESK-01"]
tech-stack:
  added: []
  patterns: [local React routes, shared permission checks, verified Vite assets, bounded transfer commands]
key-files:
  created:
    - apps/desktop/e2e/workspace-routes.e2e.ts
    - apps/desktop/src/main/workspace-transfer.ts
    - apps/web/desktop/operations.tsx
    - apps/web/desktop/resources.test.tsx
    - apps/web/desktop/routes.test.tsx
    - apps/web/desktop/routes.tsx
    - apps/web/desktop/settings.tsx
    - apps/web/lib/workspace-transfer.ts
    - packages/contracts/src/desktop-transfer.ts
  modified:
    - apps/desktop/e2e/workspace-origin.e2e.ts
    - apps/desktop/scripts/build.mjs
    - apps/desktop/scripts/packaged-workspace.mjs
    - apps/desktop/src/main/workspace-origin.test.ts
    - apps/desktop/src/main/workspace-origin.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/vite.workspace.mjs
    - apps/web/components/chat/export-dialog.tsx
    - apps/web/components/files/file-viewer.tsx
    - apps/web/components/files/server-preview.tsx
    - apps/web/components/files/shared-source.tsx
    - apps/web/components/settings/settings-sidebar.tsx
    - apps/web/desktop/client.tsx
    - apps/web/desktop/conversations.tsx
    - apps/web/desktop/router.tsx
    - apps/web/desktop/workspace.tsx
    - apps/web/lib/chat-exports.ts
    - apps/web/lib/file-mutations.ts
    - apps/web/lib/file-sharing-queries.ts
    - apps/web/lib/file-source.ts
    - apps/web/lib/file-sources.ts
    - apps/web/lib/files-queries.ts
    - apps/web/lib/import-queries.ts
    - apps/web/lib/incognito-stream.ts
    - apps/web/lib/mini-app-queries.ts
    - apps/web/lib/private-actions.ts
    - apps/web/lib/sandbox-queries.ts
    - apps/web/lib/skills-queries.ts
    - apps/web/lib/upload.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/desktop-workspace.ts
key-decisions:
  - "The installed document always remains local. Shared module and page checks decide whether to mount each view."
  - "Check final output bytes, dynamic imports and CSS references against the deployed manifest."
  - "Main owns object destinations and native save paths. Revoke active streams on account or document replacement."
requirements: ["DESK-01"]
requirements-completed: []
actuals:
  tokens: 51046
  tasks: 2
  commits: 0
duration: 57min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 24: Installed routes and local resources

The installed workspace resolves all 83 web page patterns in one local document. Settings and HR use the same access decisions as the web app. The application uses the web client's system font stack. Local styles, PDF fonts, emoji data and the PDF worker load from a verified package. Reviewed uploads, downloads, streaming reads and exports run under the active workspace identity.

## Scope and tested revision

The private execution copy started at the coordinator's graph `c6f1d0daf6052d9b275a1f6e62cd58b058504f258e221d07a7ed4a501e1eb59e`. The 32 inherited files had SHA-256 `ab3bf95a84074ce0dacae6a340117e1fe4ec8ec8ff1e2b565046c2361485547c`. The 41 source and test paths listed above have SHA-256 `a85a07eedc36d529887fe9c2512c4c49228dbb89dd3241c4be6525e1646a1803`. The ten plan paths alone have SHA-256 `e880bcce047343ad882ec99993f27ad3890d477bc9d7fae40f29588b6c9fa3cb`. The 31 approved supporting paths have SHA-256 `be7d85e5f55a9425f12249ff8a1f0a4a5a0be33bfac47bfffd2bca3c2227435b`. Each digest covers sorted repository-relative names, a NUL, exact file bytes and a NUL per entry. The summary and generated outputs are excluded. The estimate comparison uses 204,182 unified diff characters divided by four, rounded up.

## Verification

All Vitest selections used one worker. The Vitest cases had zero skips. Repeated and overlapping selections are reported separately.

| Exercise | Observed result |
| --- | --- |
| Web routes and Work Zone tracer | Before implementation, 89 failed and four existing tests passed in 2.44 s. Root had no mapping and new routes were unavailable. The first rendering pass exposed three fixture issues in 5.33 s. Both corrected gates passed 93/93 in 1.62 s and 2.61 s before resource work began. |
| Transport | The five new transfer requests returned 400 before support existed. The other 31 controls passed in 1.65 s. All 36 passed in 1.48 s. Native Save then failed both new expectations with 400 instead of 403 or 409 in 1.45 s. Both controls passed with the 36 others in 1.69 s. |
| Resource inventory and access | 17 failures and 90 passes in 1.68 s exposed missing local staging and exact resource routes. All 107 passed in 3.03 s. Three missing renderer cases failed separately in 3.00 s. Moving response schemas to contracts resolved the three consumer failures in an intermediate 2.59 s run. All 110 passed in 2.91 s. The explicit unsupported GET for `/api/v1/me/sessions` remains denied. |
| Save and media consumers | Two failures and 110 passes in 2.34 s exposed the missing save command and local object URL. The renderer and browser chat export controls passed 116/116 in 3.23 s. |
| Asset origin | Two failures and three passes in 2.17 s exposed unsupported asset paths. All five passed in 1.72 s. The additional inert media policy check failed once against four controls in 1.08 s, then all five passed in 1.32 s. |
| Installed viewer saves | Two tests failed against 38 controls in 1.38 s for the missing version and byte checks. Both browser and installed viewer cases failed against 112 controls in 2.92 s. The focused repeat passed 40/40 in 1.12 s and 142/142 with the skill and viewer body controls in 4.10 s. |
| Frozen direct selections | Routes 93/93 in 1.22 s, transport 40/40 in 1.25 s, routes and resources 115/115 in 1.95 s. |
| Expanded selections | 728/728 in 42 unit files in 81.53 s, 227/227 in four contract files in 1.64 s and 295/295 in 22 web files in 11.89 s. All 1,250 cases passed across 68 files. The disposable profile was removed. |
| Static checks | TypeScript passed for contracts, desktop and web. Biome checked 41 files with 13 existing template suggestions and no errors or warnings. Offline Semgrep 1.178.0 scanned 41 files with zero errors or findings. |
| Offline renderer | `buildWorkspace` emitted 389 files and 22,914,736 bytes, including 185 assets, 201 PDF resources, two emoji datasets and the entry document. A separate check verified every name, size and SHA-256, compiled font stacks, dark mode, reduced motion and chat CSS, both emoji datasets and worker presence. Manifest SHA-256 `61f135cfdcf91791f81287c2f7e1fbb584e26967323afa12709f1cec898b2fd5`. Vite flagged large chunks. The largest asset measured 2,935,022 bytes. |
| Renderer startup | A new emitted-graph check initially failed with 114 controls passing in 1.88 s. All 115 then passed in 2.04 s. An independent parser checked 181 emitted JavaScript files, seven of which loaded eagerly. A separate synthetic evaluation also imported the 54 page, layout and routing chunks. The final synthetic login exercised setup and capability discovery once each, displayed both form inputs and made no real network calls. |

## Commands

```sh
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/routes.test.tsx apps/web/lib/work-zone-routes.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/resources.test.tsx apps/web/desktop/routes.test.tsx
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop apps/web/components/chat/export-dialog.test.tsx apps/web/components/files/viewer-bodies.test.tsx apps/web/lib/chat-exports.test.ts apps/web/lib/file-actions.test.ts apps/web/lib/file-refs.test.ts apps/web/lib/file-sources.test.ts apps/web/lib/incognito-stream.test.ts apps/web/lib/search-model.test.ts apps/web/lib/skills-queries.test.ts apps/web/lib/work-zone-routes.test.ts apps/web/components/files/file-viewer.test.tsx apps/web/components/files/delg-sharing-viewer.test.tsx apps/web/lib/api.test.ts apps/web/components/chat/attachments/file-card.test.tsx apps/web/components/files/delg-sharing-cache.test.tsx apps/web/components/files/delg-sharing-menu.test.tsx apps/web/components/files/delg-sharing-review.test.tsx
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/files.test.ts packages/contracts/src/memory.test.ts packages/contracts/src/skill-store.test.ts packages/contracts/src/sandbox.test.ts
pnpm --filter @ocw/contracts --filter @ocw/desktop --filter @ocw/web --workspace-concurrency=1 run typecheck
```

## Deviations from Plan

- **Rule 2, shared authorization.** The installed router, client, conversation renderer and shared settings sidebar now use the same section decisions, account withdrawal exceptions, HR grants and nested layouts. Public auth transitions, restricted history and deferred views have local destinations. The API and owning modules retain their live checks. An independent inventory counted 219 unique method and route combinations. This includes all 60 inherited operations, 144 new reads and 15 new POST operations. Unsupported destinations remain unavailable.
- **Rule 1, output inventory.** The initial build emitted 447 application assets, exceeding the existing 256-entry application limit. Grouping common libraries, shared queries, themes and grammars kept the output within the application allowance. The separate pinned PDF and emoji tree has a 256-entry bound. Each file remains limited to 8 MiB and the combined inventory to 32 MiB. No new package or host download was needed.
- **Rule 2, binary data.** The former JSON-only path could not carry reviewed byte operations. The shared request schemas, installed fetch adapter and consuming hooks now preserve browser transport while routing installed requests through fixed operations. Main checks the exact document, live viewer, grant, destination, size and cancellation. An independent in-memory partition strips ambient credentials and refuses redirects for object storage. The issuer's signed URL stays in main. Browser `will-download` remains denied. For an approved save, main requests a user-selected destination and publishes the completed file without replacing an existing one.
- **Rule 3, protected package.** The runner now includes the reviewed PDF staging script and both emoji inputs in its digest. The route exercise uses the protected numeric reporter, disposable synthetic account, local stack and a fresh private session. The coordinator owns the machine lock and launches.
- **Rule 1, viewer download.** The Files menu and the viewer previously used different save paths. The viewer now repeats the owning source's check, validates shared generation and version, and aborts pending work when the scope closes. Reviewed text saves require the displayed memory revision or skill digest. The text command cannot serve bytes to the renderer. The browser retains its existing blob reader and save action. A withdrawn share invalidates its open source.
- **Rule 1, bundle startup.** The protected login check exposed an import cycle across 71 eagerly loaded files. An isolated evaluation of the exact entry modules reproduced the startup error before React mounted. Grouping related dependencies together while leaving page boundaries to Vite removed the cycle. The build now rejects static import cycles and absent eager or deferred targets.

## Threat Flags

| Boundary | Files | Controls |
| --- | --- | --- |
| Previously JSON-only member operations | `desktop-operations.ts`, `desktop-transfer.ts`, `workspace-transport.ts` | Exact methods, body types, query keys, viewer and current server authorization. The transfer command exists only on IPC. |
| Object storage and media | Both `workspace-transfer.ts` modules and `workspace-origin.ts` | Single-use references, expiry, bounded chunks and no credential forwarding. Blob URLs are restricted to inert image and media contexts and are revoked on cleanup. Scripts and workers stay local. |
| Local save target | Main `workspace-transfer.ts` and `workspace-origin.ts` | No renderer path. Native confirmation, private staging, bounded writes, fresh ownership check before publication and cleanup on cancellation. |

## Protected package

The first packaging attempt on candidate 2 stopped in the standalone Node staging hook before launching a scenario. The runner lacked the absolute `OCW_NODE_ARCHIVES` input required by ADR-0082. Repeating the absent-input check against the same pinned helper reproduced the refusal before extraction. The coordinator verified and supplied the pinned local Darwin arm64 archive. No signature or digest check changed. The next protected run built candidate 2 (`0306a5ad6dcd65846371cc588d70a8394e2dca332dd2425567610dc50a4b0e37`) and stopped at the five-second login-form check. The correction changed only `apps/desktop/vite.workspace.mjs` and `apps/web/desktop/resources.test.tsx`. All original protected checks remained in place.

Candidate 3 (`7eaa1ec3c2e25b3f3d7ec93459ba92399ab900ea88fc0505d79c4982d155e7c7`) built successfully. The fixture called reload before it had established that Electron had finished the initial load. Its request aborted before the form assertion. The same compiled renderer, isolated with in-memory responses for an absent server and a configured server, performed no automatic navigation in either state. A deterministic pending-load model reproduced the aborted reload. A test-only change in `workspace-origin.e2e.ts` waits for the actual local window, completed navigation and rendered offline state. The test still requires exactly one reload and checks for a fresh setup call and delivery. The model passed with one delivered request and failed as expected for absent calls and absent delivery.

The coordinator ran the following command under the machine lock on the frozen source above.

```sh
node apps/desktop/scripts/packaged-workspace.mjs --proof-entry workspace-origin.e2e.ts workspace-auth.e2e.ts workspace-session.e2e.ts workspace-routes.e2e.ts
```

Candidate 4 completed with exit 0 on Darwin arm64 at 15:09:52 UTC on 2026-12-15. The fresh directory package passed all four scenarios with no retries or skips. The origin test took 4.4 s, authenticated sign-in took 18,797 ms, the session scenario took 24,624 ms and the new routes scenario took 23,168 ms. The runner rechecked the bound package before and after the tests.

The routes scenario opened the profile after sign-in, followed the notification link with the keyboard, navigated back, opened Teams and Search, and reloaded Search. The test checked 1,200 px and 390 px widths, light and dark themes, focus, 200 percent text and reduced motion. It loaded the packaged emoji files, icon, font, PDF worker and related data, observed a worker ready message and verified private sessions and local documents. The packaged renderer digest matched the local manifest audit above.

| Proof input or output | SHA-256 |
| --- | --- |
| Package source | `ec762b6436bc7ad3f623761ae807d6a7399ff43c8195afafc80b5a3d468069a0` |
| Fixtures | `49725270c54991e513f380edc4d30cc2f4b2b9f92abb97d1e8d7f8229e08a1ab` |
| Tool inputs | `5d7a74bb81b970db412af642b5d3e3ae3cf9f2f80a0b6b7c42dfb52260e8017b` |
| Target | `e17be615f2ec58ef9681031073a1042eb13ac204598e724f6546802f0743457d` |
| Private result log | `ce13642a40d0638ac689945f099a491d2e14ef35e9555ff43d1959ed378aee44` |

## Remaining gates

The proof entry exercises the installed path. The ordinary shell cutover, independent publisher and viewer decisions, wider platform verification and DESK-01 closure remain separate. The native chooser and object store used synthetic peers in the deterministic tests. Existing targets require a new filename, and a filesystem that cannot publish a sibling hard link rejects the save. The coordinator retains integration, planning state and commits. Require `pnpm verify` on the exact combined source before any commit.

## Self-Check: PASSED

All 41 source paths and the phase summary exist. Recomputing the three path digests matched the frozen candidate. No new skipped cases, unfinished implementations or placeholder content were found. The unavailable states implement explicit denials. The protected result log and the renderer manifest both matched their recorded SHA-256 values. The private execution copy has no Git metadata. The coordinator owns the combined commit and shared planning records.
