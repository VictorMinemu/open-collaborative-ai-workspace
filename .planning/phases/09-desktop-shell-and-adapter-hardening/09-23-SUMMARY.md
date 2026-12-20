---
phase: 09-desktop-shell-and-adapter-hardening
plan: "23"
subsystem: desktop
tags: [electron, navigation, work-zone, messaging, realtime]
requires:
  - phase: "09-06"
    provides: Local asset verification and a protected directory package runner
  - phase: "09-11"
    provides: Frame-scoped API and realtime transport with a private cookie partition
provides:
  - Client-side navigation between the shared project, session and messaging views
  - Viewer-bound REST and topic selection with live server authorization
  - A packaged session exercise with disposable members, a synthetic device and real local persistence
affects: ["09-24", "DESK-01"]
tech-stack:
  added: []
  patterns: [shared React views, same-document history, API operation contracts, isolated network sessions]
key-files:
  created:
    - apps/desktop/e2e/workspace-session.e2e.ts
    - apps/web/desktop/conversations.test.tsx
    - apps/web/desktop/conversations.tsx
    - apps/web/desktop/router.test.tsx
    - apps/web/desktop/router.tsx
    - apps/web/desktop/workspace.tsx
    - packages/contracts/src/desktop-operations.ts
  modified:
    - apps/api/src/app.ts
    - apps/api/src/desktop-origin.int.test.ts
    - apps/desktop/e2e/workspace-auth.e2e.ts
    - apps/desktop/scripts/packaged-workspace.mjs
    - apps/desktop/src/main/workspace-origin.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/src/preload/workspace.ts
    - apps/desktop/vite.workspace.mjs
    - apps/web/desktop/client.tsx
    - apps/web/desktop/navigation.tsx
    - apps/web/lib/api.test.ts
    - apps/web/lib/api.ts
    - docs/adr/0081-bundled-workspace-origin.md
    - packages/contracts/src/desktop-workspace.ts
key-decisions:
  - "Leave the trusted document URL fixed and store a checked, viewer-bound local path in history."
  - "Use the same browser providers and module gates. Dispose of the old query cache and realtime client when the owner changes."
  - "Keep public requests independent of member credentials. Verify each authenticated operation against the active cookie owner on the server."
requirements: ["DESK-01"]
requirements-completed: []
actuals:
  tokens: 29972
  tasks: 2
  commits: 0
duration: 47min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 23: Shared sessions and conversations on the desktop

The installed entry now connects the web app’s project, session, private agent and channel views to the local navigation adapter. The installed document stays local. The API decides live membership and permissions.

## Scope and tested revision

Duration excludes the interval between the initial handoff and the coordinator's packaged result. The private copy started at the joined 09-11 graph with 6,873 verified inputs. The 15 inherited scoped files had SHA-256 `5d281921be82ffb538c431cecb05877f293e151cdff33314407d1cf46d5e5a6b`. The 22 files listed above have SHA-256 `00d668b86b9d3fdae0f719dfb6cdcc2bb460d0457834a9400e03fb77cca365bb`. The eight plan files have digest `a3555a562cc622a66af576e9c96ec7190fa06dc9d361fd36bcb6e78193b16738`. The 14 coordinator-approved supporting files have digest `8be9e1adfcfd5427076675c70a24337baa8e498911546e28aeb39ea2e2e89aa4`. Each digest hashes every sorted relative name, NUL, file bytes and NUL. The summary is excluded. The scoped unified diff spans 119,885 characters.

1. The installed entry uses the shared providers, authenticated app layout, Work Zone module gate, project picker, project page and session view. Link, route parameter, search and lazy client adapters keep the document URL constant. Back and forward restore validated local history only for the active session, user and organization. Reload cancels old reads, rechecks authentication and restores the signed-in destination. A login can return to a supported local path. Invitation and password reset input stays out of history.
2. The shared conversation views use the existing message cache and realtime cursors. The API and main process apply a bounded list of typed operations. Each member request identifies the exact viewer and still passes the owning service's normal access checks. A channel or session subscription must be authorized by the server. Revocation removes the subscription. Viewer changes remount the providers and clear the old query client. Setup and invitation acceptance acquire fresh network sessions. The renderer receives validated data. Server cookies and realtime proofs stay in the main process. Sign-in credentials never enter a member request.

## Verification

All member identities and device events were synthetic. Vitest used one worker. The broad groups below passed **985/985 in 69 files with no skips**. The focused runs and packaged tests are counted separately.

| Selection | Before implementation | Final result |
| --- | --- | --- |
| Project tracer | The new router import failed first. After a minimal entry existed, three assertions failed and 20 passed in 2.97 s. The picker and denial were missing and the import guard did not exist. | 23/23 in 2.51 s, repeated 23/23 in 2.33 s before adding conversations. 23/23 in 2.32 s on the unchanged web inputs. |
| Conversation routes and operation boundary | 4 failed and 22 passed in 1.12 s. The channel, AI route, validated return and authorized message read were absent. | 26/26 in 1.25 s. The real web permalink regression initially failed with 26 passing. All 27 passed in 1.24 s after supporting scoped message and review parameters. |
| Installed transport | An unbound read produced 400 instead of 403. Reload created a second network jar. Public invitation and conversation subscriptions failed two checks while 26 passed. | 27/27 in 0.815 s after the reload correction and 28/28 in 0.819 s with invitation and topic checks. |
| Shared API client | 1 failed and 10 passed in 0.668 s. The scoped request did not reach the bridge. | 11/11 in 0.631 s. |
| Database and live access | The first member read received 403. The new channel and invitation cases also received 403, with 8 other tests passing. | 8/8 in 8.68 s, then 10/10 in 8.76 s. Real project controls and private agent messages extended the suite to 11/11 in 9.30 s. |
| Desktop, command line, doctor and realtime client | Inherited suites retained | 698/698 across 44 files in 85.03 s after the concurrent admission fix. The previous candidate passed 695/695 in 55.51 s. |
| Browser and installed client | 41/41 inherited across four files in 3.75 s | 66/66 in nine files in 3.88 s and 181/181 in 13 distinct shared view files in 6.18 s. |
| API, identity and live reauthorization | The earlier focused failures are recorded above | 40/40 in three files in 34.13 s. The API and contracts remained unchanged after this run. |

```sh
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/router.test.tsx apps/web/lib/work-zone-routes.test.ts apps/web/components/work-zone/session-view.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/conversations.test.tsx apps/web/lib/realtime-bootstrap.test.tsx apps/web/lib/chat-window.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/desktop/router.test.tsx apps/web/lib/work-zone-routes.test.ts apps/web/components/work-zone/session-view.test.ts apps/web/desktop/conversations.test.tsx apps/web/lib/realtime-bootstrap.test.tsx apps/web/lib/chat-window.test.ts apps/web/desktop/client.test.tsx apps/web/lib/api.test.ts apps/web/lib/queries.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/components/approvals/approvals.test.tsx apps/web/components/chat/chat-sidebar.test.tsx apps/web/components/chat/dm-view.test.tsx apps/web/components/chat/inbox.test.tsx apps/web/components/shell/module-gate.test.tsx apps/web/components/work-zone/projects/projects.test.tsx apps/web/components/agent/model.test.ts apps/web/components/agent/agent-chat-list.test.tsx apps/web/lib/ai-chat-stream.test.ts apps/web/lib/ai-chat-list-cache.test.ts apps/web/lib/chat-queries.test.ts apps/web/lib/permalink.test.ts apps/web/lib/use-live-session.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts packages/realtime-client/src
python3 "$R/pgslot.py" pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/desktop-origin.int.test.ts apps/api/src/identity.int.test.ts apps/api/src/realtime-reauth.int.test.ts
NEXT_TELEMETRY_DISABLED=1 RAYON_NUM_THREADS=2 GOMAXPROCS=2 python3 "$R/typesslot.py" pnpm --filter @ocw/web build
```

The compiler lock serialized `pnpm --filter @ocw/<package> typecheck` for contracts, desktop, web and API. All passed. The separate production web build generated 69/69 pages. Its first compilation took 7.4 s with TypeScript completing in 8.3 s. The final incremental run compiled in 687 ms, checked types in 736 ms and generated the pages in 379 ms. The isolated Vite build produced 130 assets totaling 15,695,068 bytes. The largest was 2,043,605 bytes. A separate size and hash check confirmed every file against the manifest, whose SHA-256 was `33d0a0b92979b6ca5bac7bbc847cf9ec0c7bad8248e8394651160bb1ab806e2f`. Vite still reported a chunk size advisory. Biome checked 21 code files. Pinned offline Semgrep 1.178.0 scanned 22 scoped files with the repository rules and one job. Both checks were clean. The disposable command-line profile was created outside the real home and removed after verifying ownership and identity.

## Deviations from Plan

- **Rule 2, active owner and live permissions.** The previous transport supported sign-in and a single personal stream. The shared contracts, API, main process, isolated preload, browser fetch adapter and tests now support the reviewed application operations. The trusted frame, generation, cookie and response checks remain in place. Neither route history nor a supplied viewer identifies an authorized resource on its own.
- **Rule 1, reload and asset inventory.** A reload retired an established session whenever reads were pending. Read cancellation now advances the generation and retains the authenticated network session. Interrupted identity changes and writes retire it. The initial Vite output contained 325 files and exceeded the 256-file cap. Grouping the pinned highlighting grammars and inlining the exact PDF cursor asset reduced the tracer to 113 files. All original file and byte limits remain enforced.
- **Rule 3, protected fixture.** The package runner had no private session selection. Both authenticated exercises now include the API and database source inputs in their fixture digest and suppress unfiltered worker output and automatic failure context. The API refused a developer as unit lead. The fixture now gives the project lead role to the administrator and the developer remains a member. The administrator links the shared test repository. A missing catalog produced 409 during agent creation. The existing synthetic catalog enables the fixture without a model call or connected agent cell.
- **Rule 1, shared permalinks.** Candidate 1 (`e5d01c6a1d8c418c598610990623d16e364f818366da8ad418dde0b79c8367f8`) lost all six generated message and review link cases. The real web link builder now round-trips all six under the same viewer. The regression checks rejection under a different viewer. The final packaged scenario checks the second member's own default channel because the shared chat home redirects immediately after sign-in.
- **Rule 2, malformed preload calls.** A local in-memory probe of the bundled preload passed three invalid primitive inputs. Two threw and one reached the main-process validator. The preload now rejects all three with 400 and makes zero IPC calls. The main-process schema remains authoritative.
- **Rule 1, realtime admission during account replacement.** The warmed shell started multiple member reads before connecting the new viewer. The socket used the guest ceiling of eight pending operations even after the new session was established. The client treats a refused socket as expired. Three regressions failed and 28 controls passed in 1.24 s. With eight and thirty pending reads the identity refresh never reached the API. The transport keeps the guest ceiling at eight and bounds the authenticated queue at 32, reserving capacity for a fresh identity check and a single sequential socket handshake. The handshake rejects a stale viewer and still requires a matching live member, fresh proof and valid session. All 31 transport checks passed twice, in 1.18 s and 1.17 s.

## Threat Flags

| Flag | File | Description |
| --- | --- | --- |
| threat_flag: installed application operations | packages/contracts/src/desktop-operations.ts | Fixed API methods, UUID paths and bounded schemas expose a reviewed subset of authenticated resources. The server matches the live cookie owner and retains module checks. |
| threat_flag: realtime subscriptions | apps/desktop/src/main/workspace-transport.ts | The member's organization and private stream plus authorized session and conversation topics use the existing socket. Typing requires an active conversation subscription. |
| threat_flag: test-only listener | apps/desktop/e2e/workspace-session.e2e.ts | A private random loopback port reaches only the corresponding disposable test API. The forwarder never records request contents. |

## Protected package

```sh
node apps/desktop/scripts/packaged-workspace.mjs --proof-entry workspace-origin.e2e.ts workspace-auth.e2e.ts workspace-session.e2e.ts
```

The coordinator ran candidate 2 (`41fc1b99b1914387987be52a896dcbe8757b4661d3fec43446d9c41529566b9c`) on the exclusive runner. The offline origin check passed in 3.3 s and the sign-in check passed in 13,732 ms. The session exercise reached step 15 after navigation, reload, reconnect and revocation checks. The second sign-in succeeded but the fourth connection never opened. The transport correction above preserves all the packaged assertions.

The coordinator reran the protected package on candidate 3 (`dev923pkg3`). The command exited with code 0. All three cases passed with no skips. Origin took 3.7 s, authentication took 18,027 ms and the workspace session took 21,994 ms, including the second sign-in and connection. The runner recorded bound source SHA-256 `f6d78c87e937480d20b8ddb77ca7062b4fce6942403427b18b16798e59c31918`. The scoped source digest was `00d668b86b9d3fdae0f719dfb6cdcc2bb460d0457834a9400e03fb77cca365bb`.

## Remaining gates

Assumption A1 and DESK-01 remain open. Full destination coverage, binary transfers, embedded viewers and native platform verification are separate gates. The ordinary launcher remains unchanged. The coordinator owns the joined checks, planning state and any later commits. This isolated execution made no Git changes. Require `pnpm verify` on the exact combined tree before any commit.

## Self-Check: PASSED

All 22 scoped source files exist and each appears in the manifest. A separate read reproduced the source digest. The coordinator confirmed the protected development package for this revision. A1 remains open. No task commits or shared state edits were authorized in the isolated copy.
