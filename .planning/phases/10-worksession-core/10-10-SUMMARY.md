---
phase: 10-worksession-core
plan: "10"
subsystem: work-zone
tags: [desktop, device-link, local-control, redis, work-zone]
requires:
  - phase: 08-17
    provides: Authenticated device socket, current connection identity and live authority checks
  - phase: 09-11
    provides: Installed workspace session and viewer checks
  - phase: 09-18
    provides: Protected local management and supervised identities
  - phase: 09-37
    provides: Typed installed Work Zone operations and packaged acceptance
  - phase: 10-08
    provides: Independent prompt, queue and steering authority with dispatch rechecks
provides:
  - Single-use prompt origin proof for one registered project launch or prompt submission
  - Supervised desktop management confirmation awaiting a signed link receipt
  - An authenticated main-process request with a fresh challenge on each retry
affects: [10-11, 10-14]
tech-stack:
  added: []
  patterns:
    - Consume the transient reference before opening the work transaction and recheck authority in that transaction
    - Keep operation identity stable through retries while spending each short-lived challenge once
key-files:
  created:
    - apps/api/src/modules/device/prompt-origin.int.test.ts
    - apps/api/src/modules/device/prompt-origin.ts
  modified:
    - apps/api/src/app.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/device/index.ts
    - apps/api/src/modules/device/link.ts
    - apps/desktop/src/main/control-client.ts
    - apps/desktop/src/main/index.ts
    - apps/desktop/src/main/workspace-origin.ts
    - apps/desktop/src/main/workspace-transport.test.ts
    - apps/desktop/src/main/workspace-transport.ts
    - apps/local-runtime/src/control-socket.test.ts
    - apps/local-runtime/src/control-socket.ts
    - apps/local-runtime/src/daemon.ts
    - apps/local-runtime/src/device-link.ts
    - packages/contracts/src/desktop-operations.ts
    - packages/contracts/src/device-link.ts
    - packages/contracts/src/local-control.test.ts
    - packages/contracts/src/local-control.ts
    - packages/contracts/src/work-session.ts
    - packages/protocol/src/index.ts
key-decisions:
  - The typing device and the assigned execution host can be different. Confirmation gives no controller or execution authority.
  - Use a strict installed-only nonce route and one optional operation ID for prompt creation. Preserve the registered project and checkout rules.
  - Record the verification under the device and login session with only the operation ID in metadata.
requirements: [WZ-04]
requirements-completed: []
coverage:
  - id: D1
    requirement: WZ-04
    description: Bind confirmation to a specific operation and recheck live trust before any Work Session mutation.
    verification:
      - kind: integration
        ref: "apps/api/src/modules/device/prompt-origin.int.test.ts#a device-bound challenge cannot identify another member’s request"
        status: pass
    human_judgment: false
  - id: D2
    requirement: WZ-04
    description: Await a receipt from the original signed connection only for authorized supervised desktop management.
    verification:
      - kind: unit
        ref: "apps/local-runtime/src/control-socket.test.ts#only a workspace management client confirms this nonce"
        status: pass
    human_judgment: false
  - id: D3
    requirement: WZ-04
    description: Deliver one authorized outbound request through the current installed main window and private session.
    verification:
      - kind: unit
        ref: "apps/desktop/src/main/workspace-transport.test.ts#a renderer cannot select its origin or reuse another window’s challenge"
        status: pass
    human_judgment: false
actuals:
  tokens: 14976
  tasks: 3
  commits: 0
duration: 28m 2s
completed: "2026-12-16"
status: complete
---

# Phase 10 Plan 10 — Verified desktop prompt origin

**A paired desktop now confirms one authorized project start or prompt through its own supervised daemon. The Control Plane retains the decision to admit work and select its execution host.**

## Source and prerequisites

The local parent graph contained 7,008 inputs with SHA-256 `305d7d3a248d6c4145eea2fda6a807898547a58affc0552a59b8b08f38685902`. The 21 paths in the frontmatter include 19 edits and two additions. The source check counted 59,903 added and removed characters, divided by four and rounded up for actuals. These digests cover sorted relative paths, each followed by a NUL, its exact bytes and a NUL. They exclude this summary.

| Source | Paths | SHA-256 |
| --- | ---: | --- |
| Plan | 14 | `f82ae3c29b587885eae78f996457a4bc15721a99ee61b56be9b9bf16b044a741` |
| Coordinated additions | 7 | `21ea4f0d42e068ddd22bad584ee354c3a507d06bfd6b83f9cfa6c8ea442291f8` |
| Combined | 21 | `b2b12c3fc87e32f0ba96f7b1a00f33fb0f6e90c03a16b5f2f5cc0f2cfa27cc92` |

The read-only precondition check found the authenticated management contracts in `packages/contracts/src/local-control.ts`, installed transport in `apps/desktop/src/main/workspace-transport.ts`, signed socket handling in `apps/api/src/modules/device/link.ts` and public authority check in the device module. It also found the 08-17, 09-11, 09-18, 09-37 and 10-08 summaries.

## Implementation

1. The installed viewer can request a 60-second confirmation for one POST to `/api/v1/work-sessions` or `/api/v1/work-sessions/:id/prompts`. The API binds the current tenant, user, login session, configured API origin, operation, method, path, recursive canonical JSON digest, device, key generation and live connection. Transient Redis records contain identifiers, deadlines, generation numbers and hashes. Each stage uses a single atomic GETDEL. A successful confirmation cannot extend either the challenge or device authority lifetime. The signed peer's audit event records the verified device and user with the login session, tenant, time, result and operation ID. Confirmation creates no prompt or device command.
2. Only a supervised desktop can use `confirmPromptOrigin` on its protected management channel. The daemon checks the installation, instance, workspace, member, pairing, generation and resumed connection. The Device Link negotiates `promptOrigin: 1` and uses the two directional schemas exported through `@ocw/protocol`. Only challenge and operation identifiers travel in the confirmation. The receipt adds its outcome. Failed sends, expiry, negative or crossed replies, abort, suspend, shutdown and replacement retire waiters. These frames never enter the offline event log.
3. The main window captures the protected pairing and canonical outbound request. It requests the nonce on the isolated API session, checks the matched receipt and revalidates the viewer, main frame, partition, workspace, generation and session cookie before forwarding the request with the opaque reference. Redirects cannot forward proof. A known unpaired desktop retains the ordinary unverified request. The renderer has no route for challenges, no ability to select an origin device and no receipt or credential projection. Only legacy paired operations lacking an ID use the bounded in-memory retry map. Their operation ID survives a lost response within that live viewer lease. A successful response releases it. A caller-supplied operation ID stays unchanged. Replacing the viewer clears the map.

## Public API and transaction order for 10-11

- The device module registers `POST /api/v1/work-prompt-origins`. The installed main process alone sends `PromptOriginRequest` and validates `PromptOriginChallenge`. The supported outbound operation alone receives `x-ocw-prompt-origin`. The app verifies the installed marker and current cookie viewer, then validates `WorkspaceRequest` before calling `bindPromptOrigin(core: Core, req: FastifyRequest, viewer: WorkspaceViewer): Promise<void>`. This spends the confirmed reference outside the work transaction and retains the verified record only on that request.
- Import `consumePromptOrigin(req: FastifyRequest, tx: Tx): Promise<string | null>` through `../device`. After `requireUser`, call it exactly once at the beginning of `core.db.withTenant(tenant(req), async tx => ...)`, before locking a Work Session or mutating the project, grant, operation or queue. The caller must supply the acting user and their authentication session on the transaction. The helper uses `lockLiveDevice` with the live permission service, verifies current membership, generation, key, connection, owner, tenant, login session and expiry, then returns the verified typing device ID. Missing proof yields null. A supplied invalid, stale or consumed proof throws. Roll back on that error. Retrying requires a fresh challenge with the same operation ID.
- The existing caller locations are the registered project launch and prompt POST handlers in `apps/api/src/modules/work-session/routes.ts`. Pass the verified ID or null into the original user's launch or submit transaction, then perform the existing permission, consent and execution-host checks. Store the original identity on any delayed draft in 10-11. Subsequent approvals, receipt lookups and releases must retain that original identity. The execution host and typing device have separate responsibilities. This plan does not implement 10-11 persistence, idempotency or release changes.
- Source dependencies include `packages/contracts/src/{device-link,desktop-operations,local-control,work-session}.ts`, the protocol barrel, `controlExchange` and `controlListener` from `@ocw/contracts/local-control-proof`, the existing installed transport, supervisor and protected store, the signed daemon identity, and the device module's `assertCurrentDeviceAuthority`, `lockLiveDevice`, hub, tenant database, audit service and Redis client. There are no new packages, migrations, ports, keys or provider services.

## Verification

The local suites used synthetic organizations, signed test peers, isolated cookies and a disposable PostgreSQL and Redis stack. Vitest used a single worker. PostgreSQL ran through the shared admission wrapper, TypeScript through its dedicated lock and the daemon suites through the regular unit runner. Durations in the table are Vitest measurements, excluding queue time.

| Slice | First failing evidence | Passing evidence |
| --- | --- | --- |
| Signed peer and API | Owner challenge returned 403. The named tracer failed in 13.97 s. | 1/1 in 16.81 s, expanded 5/5 in 20.21 s. The feedback gate repeated the full tracer with WZ-02, 30/30 in 36.38 s. WZ-07 passed 247/247 in 90.44 s. |
| Local daemon | The new protected command failed schema recognition in 1.98 s. | Focused 1/1 in 2.73 s. Control, daemon and link including WZ-07 passed 324/324 in 105.63 s. WZ-02 passed 25/25 in 23.99 s. |
| Installed transport | The observed request order lacked the main-process challenge. The named assertion failed in 856 ms. | New group 5/5 in 1.10 s. Desktop transport, main control and local control including the real main helper passed 107/107 in 12.08 s. |
| Control catalog | Exhaustive comparison found one new entry, 51 passed and one failed in 356 ms. | 55/55 in 468 ms after adding the full command fixture while retaining exact equality. |
| Final S + A and WZ-02 | Full origin and existing lifecycle and access suites | 110/110 across 7 files in 105.23s. |
| Final U and WZ-07 | Contracts, protocol, desktop and local runtime | 569/569 across 12 files in 125.05s. |

Checks ran from `2026-12-15T23:58:08Z` through `2026-12-16T00:26:10Z`. Wall time including scheduling was 198 s for S + A and 126 s for U. The five workspace typechecks passed in 111 s including scheduling. Biome passed on all 21 files with 13 existing style notices outside changed lines.

All unfiltered passing selections completed without skipped tests. Name filters temporarily excluded 34 unrelated control tests on the first red and green runs and 55 then 51 desktop tests during the red and expanded green runs. Subsequent full-file selections covered these tests. Counts across repeats overlap.

### Commands

These are the underlying commands after admission. The isolated runner used the existing PostgreSQL and TypeScript wrappers with no nested jobs.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/prompt-origin.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/prompt-origin.int.test.ts apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/control-socket.test.ts -t 'only a workspace management client confirms this nonce'
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/control-socket.test.ts apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/workzone.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts -t 'a renderer cannot select its origin or reuse another window’s challenge'
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts -t 'installed prompt origin'
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/control-client.test.ts apps/local-runtime/src/control-socket.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 packages/contracts/src/local-control.test.ts
pnpm --filter @ocw/contracts --filter @ocw/protocol --filter @ocw/api --filter @ocw/local-runtime --filter @ocw/desktop --workspace-concurrency 1 typecheck
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/device/prompt-origin.int.test.ts apps/api/src/workzone.int.test.ts apps/api/src/modules/work-session/start.int.test.ts apps/api/src/modules/work-session/access.int.test.ts apps/api/src/modules/work-session/backstop.int.test.ts apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/realtime-reauth.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/local-runtime/src/daemon.test.ts packages/contracts/src/work-session.test.ts packages/contracts/src/work-steer.test.ts apps/local-runtime/src/git.test.ts apps/local-runtime/src/device-link.test.ts apps/local-runtime/src/control-socket.test.ts apps/desktop/src/main/control-client.test.ts apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/workspace-origin.test.ts packages/contracts/src/local-control.test.ts packages/protocol/src/index.test.ts packages/protocol/src/events.test.ts
pnpm exec biome check packages/contracts/src/device-link.ts apps/api/src/modules/device/link.ts apps/api/src/modules/device/prompt-origin.ts apps/api/src/modules/device/index.ts apps/api/src/modules/device/prompt-origin.int.test.ts packages/contracts/src/local-control.ts apps/local-runtime/src/control-socket.ts apps/local-runtime/src/daemon.ts apps/local-runtime/src/device-link.ts apps/local-runtime/src/control-socket.test.ts apps/desktop/src/main/workspace-transport.ts apps/desktop/src/main/workspace-transport.test.ts apps/desktop/src/main/control-client.ts packages/protocol/src/index.ts apps/api/src/modules/device/hub.ts apps/desktop/src/main/index.ts apps/desktop/src/main/workspace-origin.ts apps/api/src/app.ts packages/contracts/src/desktop-operations.ts packages/contracts/src/work-session.ts packages/contracts/src/local-control.test.ts
```

## Deviations from plan

- [Rule 2] The wired offer needs the actual welcome in `apps/api/src/modules/device/hub.ts`. The supervised desktop authority and window options require `apps/desktop/src/main/index.ts` and `apps/desktop/src/main/workspace-origin.ts`. Only the primary window receives this capability.
- [Rule 2] The existing installed origin allowlist in `apps/api/src/app.ts` needed a single exact main-only endpoint and proof handling after viewer validation. `packages/contracts/src/desktop-operations.ts` needed typed prompt POST support alongside the registered start and checkout paths. `packages/contracts/src/work-session.ts` adds only the optional `operationId` to the existing prompt creation schema. This keeps older clients functional until 10-11 and 10-14.
- [Rule 3] The catalog fixture in `packages/contracts/src/local-control.test.ts` now covers the new command. The complete command-set assertion remains in place.
- The coordinator approved these seven additions and owns all shared GSD records and commits. This non-Git execution snapshot contains only the local source changes and this summary.

## Remaining qualification

Local tests exercise the main-process transport with a synthetic Electron session, the authenticated local management client and daemon control handler with a signed loopback peer, and the actual API and disposable stores separately. They do not establish installed hardware, keychain or packaged acceptance. Those checks, combined integration, browser acceptance, external CI and `pnpm verify` on the exact combined tree remain with the coordinator. WZ-04 stays open for the durable operation and prompt identity work.

## Self-Check: PASSED

All listed source files exist. Their individual hashes, aggregate digest and parent comparison passed. No unlisted parent input changed. The source review found no added stub, skip, focused test, ignored type diagnostic or unrelated change. The coordinator retains merge and release ownership.
