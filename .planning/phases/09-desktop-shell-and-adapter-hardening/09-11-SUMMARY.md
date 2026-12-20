---
phase: 09-desktop-shell-and-adapter-hardening
plan: "11"
subsystem: desktop
tags: [electron, authentication, workspaces, realtime]
requires:
  - phase: "09-06"
    provides: A private origin, verified local assets and a locked disposable directory package
provides:
  - A frame-scoped sign-in transport with isolated HttpOnly cookies and bounded requests
  - Account-bound realtime renewal and revocation through the existing identity service
  - A protected package exercise against the local API, PostgreSQL and Redis
affects: ["09-23", "09-24"]
tech-stack:
  added: []
  patterns: [sandboxed preload, ephemeral Electron sessions, exact origin checks, dual session proof]
key-files:
  created:
    - apps/desktop/src/main/workspace-transport.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/e2e/workspace-auth.e2e.ts
    - apps/api/src/desktop-origin.int.test.ts
    - apps/desktop/src/preload/workspace.ts
    - packages/contracts/src/desktop-workspace.ts
  modified:
    - apps/desktop/src/main/workspace-origin.ts
    - apps/web/desktop/client.tsx
    - apps/api/src/app.ts
    - apps/api/src/modules/identity/auth.ts
    - apps/web/lib/realtime-bootstrap.test.tsx
    - apps/desktop/scripts/build.mjs
    - apps/desktop/e2e/support/workspace-proof.ts
    - apps/desktop/e2e/support/workspace-application.ts
    - apps/web/lib/api.ts
    - apps/web/lib/realtime.tsx
    - apps/web/lib/runtime-config.ts
    - apps/api/src/modules/realtime/gateway.ts
    - packages/contracts/src/index.ts
    - docs/adr/0081-bundled-workspace-origin.md
    - apps/desktop/scripts/packaged-workspace.mjs
    - apps/web/lib/api.test.ts
    - apps/desktop/src/shared/channels.ts
key-decisions:
  - "Use a dedicated main-process network partition. The sandboxed login document never receives cookie values or socket credentials."
  - "Check the active frame and generation throughout asynchronous operations. Changing the account retires the old partition."
  - "Match the short-lived proof to the exact current user, session and organization on the server."
requirements: ["DESK-01"]
requirements-completed: []
actuals:
  tokens: 29993
  tasks: 2
  commits: 0
duration: 71min
completed: "2026-12-15"
status: complete
---

# Phase 9 Plan 11: Sign-in and realtime from the installed origin

The bundled desktop page uses the shared login form. Its own private network session handles authentication and opens the signed-in member's realtime stream. The API denies a mismatched cookie, token, viewer or organization before accepting an installed socket.

## Scope and tested revision

The integrated snapshot followed the frozen 09-06 package inputs (`724ee05e9748c8fe840f1ea31f85a4b777174773570b910e370c97592fe8a7b1`). The 17 pre-existing files in this scope had digest `2c025c01a5126d98fe38df6af7752bf7ff07a491809e1eaf45df601908449aa8`. The 23 listed sources have SHA-256 `e27f10ef1c2a807343a341c1181777635414b60fb26b083275503fe717479576`. Each digest covers sorted relative names and file contents separated and terminated by NUL bytes. The summary is excluded. The nine planned paths have digest `8ecb31a843eff6a6812371a74d10c2853b7e1d3e81b433e0b352ee51c1aa05c8`. The 14 coordinator-approved supporting paths have digest `a535698fd2ca4e36ab4d4c8659c90e8526cbd0dbf778264d7a74ee5f4ebd87c5`. The scoped unified diff spans 119,971 characters.

1. The sandboxed login preload limits IPC size and destination. The main process enforces a strict operation map for setup status, capabilities, email sign-in, session status, sign-out and the existing email-only password reset request. It repeats validation against the current top frame, document, partition and window before and after asynchronous work. The configured workspace alone supplies the destination. Only typed JSON crosses back. Redirects, raw headers, binary requests, oversized replies and credential endpoints fail closed. Every sign-in attempt uses an independent cookie jar.
2. The main process checks the current member and obtains a fresh proof before each connection. It compares the full issuer and audience to the configured API and sends one matching host-only HttpOnly session cookie on the fixed upgrade. It validates the negotiated protocol and limits subscription to the viewer's own stream. It checks the wall clock at open, send and receive so queued work cannot outrun a suspended timer. The server applies the exact installed origin to its small auth and realtime surface. The cookie and verified JWT must agree on the active session, user and organization. Sign-out invalidates pending requests and closes the socket. The web client keeps its existing authentication path.

## Verification

All checks used local synthetic identities and one worker. The broad, non-overlapping result is **720 passed across 50 files, with zero skips**. Focused checks and earlier repetitions below are excluded from this total. The two protected packaged cases are counted separately.

| Selection | Before the change | Final observation |
| --- | --- | --- |
| Desktop transport | Missing module on the first run. The default refusal then failed 8 of 10 assertions, including sign-in returning 403 instead of a filtered 200. | 13/13 in 1.05 s and again in 1.04 s before realtime expansion. The socket added five failing tests, then 18/18 passed in 0.90 s. Three wake cases failed before the expiry guard, then 21/21 passed in 0.92 s. |
| Shared REST client | 6/6 in 0.98 s | 6/6 in 1.36 s and again in 1.28 s at the tracer gate. Four additional installed transport cases passed in the broader web group. |
| Web realtime | 2 failed, 10 passed. The installed constructor was absent. | 12/12 in 1.11 s including late-open cancellation and account replacement. |
| Desktop, shared helpers, CLI, doctor and realtime client | Initial 634/634 in 56.54 s | 637/637 across 43 files in 57.76 s after the wake tests and again in 48.38 s on the smaller preload. The transport and origin also passed 25/25 in 1.09 s. With the initiator regression and concurrent desktop cases, 653/653 passed in 60.62 s. The final 43-file selection passed 657/657 in 58.16 s. Each run used a fresh private profile outside the real home. Cleanup verified ownership and identity. |
| Shared web login, API, query and realtime tests | Focused checks above | 27/27 across four files in 2.40 s. |
| Disposable API, PostgreSQL and Redis | 6 failed, 29 passed in 37.02 s. The local origin had no CORS response, an invalid origin could mutate a session and the authorized socket received 403. | 36/36 across three files in 34.89 s. Tests include expiry between upgrade and subscription, valid signed but expired claims, two members, independent sessions, a second organization with both memberships retained, membership loss and sign-out. |

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/api.test.ts
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/realtime-bootstrap.test.tsx
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts packages/realtime-client/src
pnpm exec vitest run --project web --maxWorkers 1 apps/web/lib/realtime-bootstrap.test.tsx apps/web/lib/api.test.ts apps/web/lib/queries.test.ts apps/web/desktop/client.test.tsx
python3 "$R/pgslot.py" pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/desktop-origin.int.test.ts apps/api/src/identity.int.test.ts apps/api/src/realtime-reauth.int.test.ts
```

The serial typecheck gate ran `python3 "$R/typesslot.py" pnpm --filter @ocw/<package> typecheck` for desktop, web, contracts and API. All four passed. Biome found no changes in the 22 code files. Pinned offline Semgrep 1.178.0 scanned all 23 files with the repository rules and one job, with no findings or errors. The new diff contained no skipped tests or unfinished markers.

## Deviations and mitigations

- **Rule 2, sender attribution.** The custom protocol handler lacks the sending frame. Added a dedicated sandboxed preload and per-window IPC with explicit frame checks. The offline proof retains its original renderer and no preload. The shared contract and its single sorted export, the build entry, REST and realtime clients, gateway and proposed ADR-0081 carry this change. The local fixture offers no test override in ordinary or release builds. The auth proof adds API, database, migration and post-migration files to its fixture digest.
- **Rule 1, socket teardown.** One repetition passed all 35 assertions but failed its 180 s teardown hook. That run was rejected. The fixture now drains accepted and refused sockets and destroys its own interrupted upgrades. The repeat completed cleanly with a further live expiry regression.
- **Rule 3, isolated build types.** A direct import of the server test fixture pulled server-only response types into the DOM project. The protected proof loads that same fixture through a fixed relative module location with a narrow test interface. A separate API typecheck saw an unfinished checkout dependency while another plan was in progress. The check passed when the dependency landed. No unrelated source was changed.
- **Rule 2, wake timing.** A machine can resume with queued frames ahead of the renewal timer. Three wall-clock regressions exposed this in opening, receiving and sending. Each path now retires the expired proof and requests a fresh connection.

- **Rule 3, sandbox startup.** In the first package run the offline login loaded, but the installed login form did not appear within 15 s. An isolated preload probe accepted the 1,872,538-byte bundle with browser globals and failed without a text encoder. The sandbox now imports only the dedicated channels and type declarations. The main process retains full request and sender validation. The 1,261-byte replacement passed both probes. The protected reporter discards raw test output and suppresses automatic failure context. It records only fixed numeric stage and outcome counters.
- **Rule 1, installed network initiator.** The second protected trial stopped before the real setup read. Electron [44.4.5's fetch adapter](https://github.com/electron/electron/blob/v44.4.5/lib/browser/api/net-fetch.ts#L77-L100) derives its request initiator from the request's Origin header. The modeled preflight regression failed with 502 while 25 cases passed in 1.08 s. The desktop pins the exact installed origin in the send hook after live request validation. The main process no longer sets an initiator on the initial Request. The API rejects an installed marker without its trusted origin. The same 26 cases passed in 1.18 s. The proof observes passive status counters only.
- **Rule 1, main-process connection.** The pinned [Electron WebSocket constructor](https://github.com/electron/electron/blob/v44.4.5/docs/api/web-socket.md) is exposed through the `net` module. The top-level class declaration in the generated types allowed an incorrect import. The constructor-shape and explicit-origin checks produced two failures with 25 passes in 1.16 s. The network module now opens the configured socket with the exact local origin and the current isolated session. All 27 passed in 1.12 s.
- **Rule 2, explicit upgrade credentials.** The installed origin differs from the API site. The protected proof measured a missing SameSite cookie. Five new or strengthened assertions failed while 25 passed in 1.15 s. The main process checks the exact `AccessTokenClaims` shape, issuer, audience, issue and expiration times, user, session and organization. It reads only that lease's single matching host-only HttpOnly cookie with the expected name, scope, transport security and lifetime. It checks generation and time again immediately before opening the fixed socket. The handshake has ambient cookies disabled and cannot redirect to another host. All 30 focused cases passed in 1.20 s, including secure-host and delayed cookie-read controls. The synthetic stack allocates its own service port after identity configuration. A test-only random loopback TCP listener forwards only to that service, allowing its configured issuer to match the tested endpoint. It does not inspect or save any bytes. Teardown closes both ends and the disposable stack.

## Threat flags

| Flag | File | Additional boundary |
| --- | --- | --- |
| threat_flag: IPC | apps/desktop/src/preload/workspace.ts | The isolated document can request only validated operations. It cannot choose a URL, provide authentication headers or read a token. |
| threat_flag: local session | apps/desktop/src/main/workspace-transport.ts | Each network lease is private and ephemeral. Retirement aborts requests, closes the socket and discards the jar. |
| threat_flag: upgrade | apps/api/src/modules/realtime/gateway.ts | The installed upgrade requires a live matching cookie and signed proof. An expired session cannot subscribe. |
| threat_flag: test-only listener | apps/desktop/e2e/workspace-auth.e2e.ts | A random loopback port maps the private test issuer to its local API. It has no routing input, external listener or traffic log. |

## Package checks and open gates

The coordinator ran the directory package check with a compile-time test entry in an isolated development build. On the first attempt the offline case passed in 3.3 s. The installed test timed out before any credentials were entered. Its cleanup released the machine lock and removed the package. The coordinator stopped that failed parent process after Node stalled on shutdown. On the second attempt the offline case passed in 3.4 s. The installed document, isolated preload, bridge and renderer initialized, but setup returned 502 before the API observed a request. On the third attempt the offline case passed in 3.3 s. The installed case reached the real sign-in, HttpOnly cookie, authenticated `/me` and token issuance. No upgrade reached the server. The fourth attempt reached the exact installed WebSocket origin. Chromium withheld the session cookie, so the API did not admit the socket.

The fifth attempt passed **2/2 with zero skips** on macOS arm64 at 03:13:26 UTC. The offline case took 3.2 s and the installed case took 13.332 s. The latter verified real login while web HTML was unavailable, HttpOnly storage outside the renderer and default profile, `/me`, two separately authorized upgrades across a forced disconnect, sign-out and reload. The locked runner returned zero. It checked the package and inputs at both ends of the run.

| Receipt component | SHA-256 |
| --- | --- |
| source | `94f1b2f74e5a050dd62e43502ee40a8631e7a769caa29581c2249a428ec85c5f` |
| fixture | `5859a795c18e96a6520e22df2172abeffa301f274723fb3b30df10a2dba92b91` |
| tools | `5d7a74bb81b970db412af642b5d3e3ae3cf9f2f80a0b6b7c42dfb52260e8017b` |
| target | `344f6986af0c45f90d5096b5c7fd2290d27c8fb77961182952cd33236142b845` |
| archive | `f8424bbf282cccf4fb2a219d4285acd3e2dd614e5a5f0656b7baafbfc44dc897` |
| main | `5b13e7c4f06677169d5fead0248891404bd131306f8bc24903a9e595f86f02fe` |
| renderer | `c1655fe3d37fb22ece64e924d81e0d139fb1837dbd91e27772eea2515b39e13b` |
| daemon | `a3ba890e90898aa65d977cafed8d3e562933815cd5eb9f5bca791b777f057e5c` |

The coordinator owns the combined PostgreSQL wave and exact combined `pnpm verify` before any commit. This private snapshot made no Git or shared planning-state changes. The development package does not establish release signing, platform parity or embedded viewer isolation. DESK-01 and assumption A1 remain open for the complete platform evidence.

```sh
node apps/desktop/scripts/packaged-workspace.mjs --proof-entry workspace-origin.e2e.ts workspace-auth.e2e.ts
python3 "$R/pgslot.py" pnpm exec vitest run --project integration --maxWorkers 1 device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts
```


## Self-Check: PASSED

All 23 listed sources and this summary exist. Independent digest checks matched the nine planned paths, 14 supporting paths and full scoped set after the packaged run. The private receipt matches the two passed cases. No commit or shared planning-state update was made in the isolated snapshot.
