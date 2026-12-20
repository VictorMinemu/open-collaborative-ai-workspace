# Phase 8 · Device Trust, Protocol and Work Zone Permissions

<!-- DATA_c7pto70o_START -->
**Research date** 2026-12-14 · **Confidence** MEDIUM · **Scope** Working tree during 07.29–07.39, source review only [VERIFIED: .planning/STATE.md:4-11,28-36] `status: executing`, `state_head: 4cd8c086e1424fed89e8b11987537f70316bade8`. Recheck against the final integration revision before execution.
<!-- DATA_c7pto70o_END -->

<user_constraints>
## User Constraints

<!-- DATA_0khl78no_START -->
Use the published scope and accepted ADRs. The Phase 8 directory had no separate context in the GSD initialization result [VERIFIED: GSD init.phase-op 8] `"has_context": false`. The design recommendations below are proposals. They do not amend the PRD or accept a migration.
<!-- DATA_0khl78no_END -->

- Start with DEV-01. Prove the protocol at both endpoints before parallel desktop work. Preserve the shipped relay, project restrictions and session behavior. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:62-75] `Start with DEV-01.` [VERIFIED: .planning/ROADMAP.md:3116-3135] `DEV-01, DEV-02, DEV-03, DEV-06`
- Preserve ordered shutdown as an integration requirement. The accepted contract says `drain: 1` and `drain.ack`. Treat its endpoint merge and tests as pending on this snapshot. [VERIFIED: docs/adr/0076-device-link-ordered-shutdown.md:16-34] [VERIFIED: apps/api/src/modules/device/hub.ts:928-935] `type: "welcome"`
- Keep integration work first. [VERIFIED: AGENTS.md:143-148] `First finish 07.29–07.39.`
</user_constraints>

## Summary

<!-- DATA_1vojwdsx_START -->
Build one end-to-end protocol slice through both production entry points. Expose the already Apache-licensed schemas through a narrow protocol workspace, negotiate an explicit resume exchange and test an older peer. Then replace the long-lived credential while keeping the existing device ID and short-lived JWT boundary. The headless flow already has polling and human approval. It still returns `deviceToken`. [VERIFIED: packages/contracts/package.json:2-9] `"license": "Apache-2.0"` [VERIFIED: apps/api/src/modules/device/enroll.ts:33-68] `tokenHash: sha256Hex(deviceToken)` [VERIFIED: docs/adr/0008-short-lived-jwts-for-websockets-and-device-link.md:45-51,63-66] `POST /api/v1/devices/token`
<!-- DATA_1vojwdsx_END -->

<!-- DATA_srfg3mam_START -->
Extend the existing device cards and permission resolver. The current system already decides `device.revoke` and filters sessions by `work_session.read`. Authorize each session before counting it. Keep the four participant templates separate from organization roles, session audience, device grants and runtime modes. [VERIFIED: apps/web/components/settings/devices-settings.tsx:235-243] `d.viewerCan?.includes("device.revoke")` [VERIFIED: apps/api/src/modules/work-session/routes.ts:418-435] `perms.filter(req, tx, rows, "work_session.read", (r) => r.facts)`
<!-- DATA_srfg3mam_END -->

## Architectural Responsibility Map

<!-- DATA_g4db0hu0_START -->
| Capability | Primary tier | Supporting tier | Planning boundary |
|---|---|---|---|
| Wire validation | Apache workspace | API and daemon | A single schema instance for `DeviceToServerFrame` and `ServerToDeviceFrame`. [VERIFIED: packages/contracts/src/device-link.ts:693-721,896-910] |
| Enrollment | API and authenticated Settings | Redis, PostgreSQL | Deterministic transition from `"pending"` to `"approved"` or `"denied"` before tenant-scoped consumption. [VERIFIED: apps/api/src/modules/device/pairing.ts:97-110,325-341,390-428] |
| Signing and verification | Daemon signs, API verifies | Local protected storage, identity module | Preserve the independent daemon and `device.link` authorization. [VERIFIED: docs/adr/0005-local-runtime-daemon-process-model.md:20-27] `standalone Node process with no Electron imports` [VERIFIED: apps/api/src/modules/device/auth.ts:22-40] |
| Replay and revocation | API relay and Work Session | PostgreSQL, Redis, daemon | Database commands and current-connection identity govern delivery. [VERIFIED: apps/api/src/modules/device/hub.ts:1093-1113,1129-1146] `"pending", "sent"`, `"acked"`, `"failed"` |
| Session projections and rights | Work Session and Organization modules | Settings and RLS | Resolve from `app.work_session_access` through `sessionFacts` and `resolveEffectivePermissions`. [VERIFIED: apps/api/src/modules/work-session/facts.ts:82-96] [VERIFIED: apps/api/src/modules/organization/permissions/resolve.ts:305-396] |
<!-- DATA_g4db0hu0_END -->

<phase_requirements>
## Phase Requirements

<!-- DATA_vsg2zii1_START -->
The requirements register uses earlier section numbers. Follow the current headings `29. Work Zone Permissions`, `35. Unified Session Event Protocol`, `37. Device Relay`, `38. Device Management` and `99. Non-Functional Requirements`. [VERIFIED: docs/prd/PRD.md:1075-1095,1270-1315,1356-1410,3268-3286]
<!-- DATA_vsg2zii1_END -->

<!-- DATA_uzqviy8h_START -->
| ID | Requirement and evidence | Phase exit |
|---|---|---|
| DEV-01 | `packages/protocol` and `RuntimeCapabilities` [VERIFIED: .planning/REQUIREMENTS.md:222-222] | Both endpoints import the same Apache schemas. Executable compatibility, event, direction, resume and capability fixtures. |
| DEV-02 | `Ed25519` and `RFC 8628` [VERIFIED: .planning/REQUIREMENTS.md:223-223] | Confirmed enrollment, proof at exchange and socket, safe renewal and migration, signed rotation, no credential downgrade. |
| DEV-03 | `online/offline, last seen, runtime versions, active sessions` [VERIFIED: .planning/REQUIREMENTS.md:224-224] | Owner and administrator views, restricted member view, immediate live revocation across instances. |
| DEV-06 | `Owner / Collaborator / Reviewer / Viewer` [VERIFIED: .planning/REQUIREMENTS.md:227-227] | All 15 actions have a resolver decision and a tested template matrix. Preserve legacy behavior without a template. |
| DEV-04, DEV-05 | `Delivered` [VERIFIED: .planning/REQUIREMENTS.md:1111-1112] | Regression controls for outbound transport, grace, redelivery, safe registered projects and path containment. Keep `device_commands` [VERIFIED: packages/db/src/schema/app.ts:2992-2999]. |
<!-- DATA_uzqviy8h_END -->

Leave product-level adapter mode enforcement, Git base, writer arbitration, authenticated shell IPC, packaging, signing, updates and real sleep/wake qualification to Phase 9. Phase 10 owns durable participant assignment and enforcement on every action, user-visible denial events, host acceptance, full queue, checkpointed transcript, follow and diff journeys. Phase 8 must protect every route it changes and prove the resolver and wire contract independently. Preserve `WZ-02` and `WZ-07`. `DEV-07` is superseded by `ART-06` in Phase 12. [VERIFIED: .planning/ROADMAP.md:3134-3169] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:77-106]
</phase_requirements>

## Project Constraints (from AGENTS.md)

<!-- DATA_smrwxoaz_START -->
- Use English, Conventional Commits, a new ADR for architectural changes, explicit PRD reconciliation, immutable accepted ADRs and public module exports. Follow GSD, assign each path one writer, preserve evidence and machine locks, and require `pnpm verify` on the exact combined tree before a commit. Keep the current waves local under their combined PR policy. [VERIFIED: AGENTS.md:91-117,141-161] `Contracts first.` [VERIFIED: CLAUDE.md:5-12] `Use plan mode`
- Keep cloud-owned sessions, approvals, queues and audit, one writer per working tree and runtime-specific logic inside adapters. Preserve first-class agent identity, agent channel and sponsor restrictions. Intersect every applicable layer and let explicit deny win. Use stable IDs, self-hosted infrastructure and complete sensitive-action audit without secrets. [VERIFIED: AGENTS.md:13-32,55-58] `Multiple controllers, one execution authority.`
- Keep strict TypeScript, Zod boundaries, the modular monolith, constructor wiring and tenant transactions via `withTenant()`. Use the app database role, RLS, real ephemeral PostgreSQL, cross-tenant tests, failing tests first, colocated unit tests, browser proof for changed screens and the existing guards. Avoid `any` and `@ts-ignore` except documented linked exceptions. [VERIFIED: AGENTS.md:38-42,106-117]
- Only repo-relative paths may cross the wire. Apply `contain()` and `redact()` to every outbound field and route unknown native events to `runtime.raw`. Use pinned fixtures. Use `SecretReference`, protect logs and credentials, treat third-party inputs as untrusted, and preserve all tool, sandbox, MCP, browser, local folder and approval checks. No daemon TCP listener, direct plugin installs or ad hoc bypass. Destructive commands, non-ephemeral migrations and main pushes require explicit human confirmation. [VERIFIED: AGENTS.md:25-32,72-79,124-139]
<!-- DATA_smrwxoaz_END -->

## Standard Stack

<!-- DATA_zflbaerx_START -->
| Existing component | Recorded pin or constraint | Reuse |
|---|---|---|
| Node, pnpm, TypeScript | `24.22.1`, `"pnpm@12.8.1"`, `"typescript": "7.0.2"` [VERIFIED: .nvmrc:1-1] [VERIFIED: package.json:4-8,40-41] | Built-in cryptography. Keep the workspace lock and exact pins. |
| Contract and API manifests | `"zod": "4.6.5"`, `"fastify": "5.12.5"`, `"@fastify/websocket": "11.3.1"`, `"better-auth": "1.7.6"` [VERIFIED: packages/contracts/package.json:22-24] [VERIFIED: apps/api/package.json:26-31,47-55,77-77] | Existing DTOs, scoped form parser, gateway hooks and issuer. |
| Runtime and desktop manifests | `"ws": "8.21.3"`, `"electron": "44.4.5"` [VERIFIED: apps/local-runtime/package.json:29-36] [VERIFIED: apps/desktop/package.json:27-36] | Client headers and desktop main process storage. |
| Integration stack | `Real PostgreSQL 18 + Redis 8` [VERIFIED: apps/api/src/testing.ts:82-91] | Test the same RLS, locks and pub/sub as production. |
<!-- DATA_zflbaerx_END -->

## Package Legitimacy Audit

<!-- DATA_aplq3yck_START -->
No external installation or version change proposed. These are repository pins, with no registry freshness or publication-date claim. Add only the internal workspace and its lockfile links during implementation. Retain `saveExact: true` and `minimumReleaseAge: 10080`. [VERIFIED: pnpm-workspace.yaml:1-8] Reopen the package audit if a native helper needs an external dependency.
<!-- DATA_aplq3yck_END -->

## Architecture Patterns

### System Architecture Diagram

Recommended flow for DEV-01 through DEV-03 [ASSUMED] A1.

```text
Desktop / headless daemon → protected key → public key + device authorization request
                                                ↓
Signed-in Settings → code + key confirmation → API resolver → deny / expire → stop
                                                ↓ allow
                       Redis pending record → tenant enrollment → bind device public key
                                                ↓
Daemon → fresh signed exchange → API issuer → short-lived device JWT
                                                ↓
Outbound WSS → verify JWT + current grant → challenge on this socket → proof?
                                          failed ↓             ↓ verified
                                              close        hello + negotiate
                                                                 ↓
                       DB command ledger ← reconcile sessions → resume + replay → ack
                                                                 ↓
Settings ← authorized counts ← session resolver ← persisted events / status
    └→ revoke → commit identity invalidation → close every link → reconcile sessions
```

### DEV-01 · Split the import surface, keep one definition

<!-- DATA_ryutl9qn_START -->
1. Create the requested `packages/protocol` as an Apache-2.0 workspace with a local license, explicit exports and a one-way dependency on `@ocw/contracts`. Keep shared Zod definitions in contracts under the project rule. Expose named protocol exports through the new workspace. Set both endpoints to consume it directly. Avoid a reverse import, duplicate enums, broad export of unrelated domains or a second parser. Test object identity through both entry points, old imports, frozen install, declaration/type checks, packaged daemon and API image. Record the ownership decision in an ADR. [VERIFIED: .planning/ROADMAP.md:3125-3126] [VERIFIED: AGENTS.md:87-88,113-114] [VERIFIED: packages/contracts/package.json:2-5] [VERIFIED: packages/contracts/src/index.ts:36-38,110-110] `export * from "./device-link"`, `export * from "./session-events"`
2. Derive a wire-only runtime schema from the adapter fields `supportsSteer: boolean`, `supportsResume: boolean`, `supportsPermissionModes: readonly PermissionMode[]`, `supportsImages: boolean`. Keep `workspaceMcp?: (version: string | null) => boolean` local. Mode values are `["default", "acceptEdits", "plan", "auto", "fullAccess"]`. Advertise only the effective modes. Retain `steer: z.literal(DEVICE_STEER_VERSION).optional()` for older consumers and check that the adapter actually implements steering. Align the hello, maintenance refresh and folder-service detection paths. Test contradictory/missing fields, both installed adapters, the fake, and per-runtime selection. [VERIFIED: apps/local-runtime/src/runtime.ts:64-80] [VERIFIED: packages/contracts/src/session-events.ts:13-24] [VERIFIED: packages/contracts/src/device.ts:28-38] [VERIFIED: apps/local-runtime/src/daemon.ts:1434-1448]
3. Keep `DEVICE_LINK_PROTOCOL_VERSION = 1` and `protocolVersion: z.number().int()`. Reject duplicate or unsupported hello with `4426` before publishing online. Add an optional mutually negotiated, versioned `resume` exchange. A capable peer confirms its live session set and receives only server-owned cursors for authorized sessions. Reconcile once through `onHello`, then open replay. Keep omitted inventory distinct from an empty array. Older frame fixtures continue using hello inventory. A version mismatch must never trigger an authentication downgrade. [VERIFIED: packages/contracts/src/device-link.ts:64-75,311-325] `sessions: z.array(z.string().max(128)).max(1000).optional()` [VERIFIED: apps/api/src/modules/device/link.ts:169-192] [VERIFIED: apps/api/src/modules/work-session/service.ts:2131-2192] `hello.sessions ? new Set(hello.sessions) : null` [VERIFIED: .planning/REQUIREMENTS.md:222-222]
4. Keep the ordered close capability independent. Negotiate `drain: 1` on welcome. Stop taking commands, send one fresh UUID `drain` after terminal events, and wait up to three seconds for matching `drain.ack` on that retiring socket. Never replay either marker. Reply through the ordered handler on the authenticated current connection only. Preserve legacy close, replacement, abrupt disconnect, revocation, fast handover and independent binary browser frames. The marker acknowledges ordering alone. [VERIFIED: docs/adr/0076-device-link-ordered-shutdown.md:16-34]
<!-- DATA_ryutl9qn_END -->

### Event coverage and replay

Use an exhaustive fixture table for all 30 PRD names below. Each row must name the producer, accepted direction, bounded fields, durable or ephemeral delivery, and its existing representation or new typed contract. Keep new server-owned actions out of device input. Avoid dual emission and accidental duplicate timeline entries. [VERIFIED: docs/prd/PRD.md:1270-1315]

<!-- DATA_oe1ni23b_START -->
| Conceptual event names from the PRD | Implementation task |
|---|---|
| `session.started`, `session.waiting`, `session.completed`, `session.failed` | Map lifecycle through `session.state` and status, preserving start metadata. [VERIFIED: packages/contracts/src/session-events.ts:64-74,101-125] [VERIFIED: docs/prd/PRD.md:1275-1278] |
| `assistant.message`, `assistant.thinking`, `tool.requested`, `tool.started`, `tool.output`, `command.started`, `command.completed`, `file.changed`, `git.diff` | Preserve `tool.completed` output and separate `diff.result` transport. Define bounded missing representations. Keep content behind its reader permission. [VERIFIED: packages/contracts/src/session-events.ts:145-165] [VERIFIED: packages/contracts/src/device-link.ts:428-443] [VERIFIED: docs/prd/PRD.md:1280-1291] |
| `approval.requested`, `approval.resolved`, `participant.joined`, `participant.left`, `participant.typing` | Preserve approval ownership and resolution checks. Keep participant authority on the server and typing ephemeral. [VERIFIED: packages/contracts/src/session-events.ts:166-179] [VERIFIED: apps/api/src/modules/work-session/routes.ts:861-879] `browserApproverRule` [VERIFIED: docs/prd/PRD.md:1293-1298] |
| `prompt.created`, `prompt.updated`, `prompt.queued`, `prompt.reordered`, `prompt.cancelled`, `execution.steered` | Project prompt changes from the authoritative queue. Only a confirmed `prompt.steered` means a join. [VERIFIED: apps/api/src/modules/work-session/routes.ts:745-803] [VERIFIED: packages/contracts/src/session-events.ts:135-144] [VERIFIED: docs/prd/PRD.md:1300-1306] |
| `file.requested`, `file.shared`, `file.downloaded`, `artifact.created`, `session.followed`, `permission.denied` | Define server-side schemas and privacy tests now. Defer the respective product journeys. Never put a private denial or path onto an organization stream. [VERIFIED: docs/prd/PRD.md:1308-1314] [VERIFIED: AGENTS.md:23-32,58-58] |
<!-- DATA_oe1ni23b_END -->

<!-- DATA_cpzubden_START -->
- Distinguish an unknown native event (`runtime.raw` after bounded sanitization) from an invalid wire frame (`invalid_frame`). Preserve API-only `"runtime.thread_reset"`, `"account.switched"`, `"session.owner_changed"` and ephemeral `"assistant.delta"`. Validate provenance before accepting sequence progress. [VERIFIED: packages/contracts/src/session-events.ts:228-247] [VERIFIED: apps/api/src/modules/device/link.ts:156-173] [VERIFIED: apps/api/src/modules/work-session/service.ts:3212-3254]
- Keep at-least-once delivery for `device_commands`. Accept an ack only for the authenticated device, current generation and locked `"pending"` or `"sent"` row. Repeated acks do nothing. Test duplicate requests while execution is still pending and after failure. `this.remember(cmd.id)` currently precedes execution for ordinary commands. Replay the known outcome, never synthesize success for an unfinished effect. [VERIFIED: packages/db/src/schema/app.ts:2992-3000] [VERIFIED: apps/api/src/modules/device/hub.ts:1093-1112,1129-1147] [VERIFIED: apps/local-runtime/src/daemon.ts:1953-1992]
- The daemon uses `private readonly offline: DeviceToServerFrame[] = []`, removes with `this.offline.shift()` on send and seeds sequence numbers from `Date.now() * 1000`. The API drops `frame.localSeq <= s.lastLocalSeq`. Test clock rollback and lost sends. For negotiated replay, wait for the server's committed high-water mark before pruning retained durable frames, advance the next sequence above it, bound the queue and surface gaps. Keep client stream cursors, command acks, usage receipts and shutdown markers separate. Do not claim durable offline event storage across process death. [VERIFIED: apps/local-runtime/src/device-link.ts:49-56,103-117,224-238,306-309] [VERIFIED: apps/local-runtime/src/daemon.ts:1766-1779] [VERIFIED: apps/api/src/modules/work-session/service.ts:3246-3254]
<!-- DATA_cpzubden_END -->

### DEV-02 · Enroll the device and prove control

<!-- DATA_qh7yvxvs_START -->
**Existing behavior.** The server already implements a two-code approval ceremony with hashed, short-lived Redis state, rate limits, a conditional decision plus compensating rollback and tenant enrollment. The constants are `PAIRING_TTL_SECONDS = 600`, `PAIRING_INTERVAL_SECONDS = 5` and `PAIRING_SLOW_DOWN_STEP_SECONDS = 5`. The client currently sends `"content-type": "application/json"` with `JSON.stringify({ deviceCode })`. The contracts use `verificationUriComplete`, `expiresIn` and a nested error envelope. [VERIFIED: packages/contracts/src/device-pairing.ts:72-124] [VERIFIED: apps/local-runtime/src/pair.ts:120-170,180-197] [VERIFIED: apps/api/src/modules/device/pairing.ts:180-208,312-341,386-428] `store.undecide`
<!-- DATA_qh7yvxvs_END -->

<!-- DATA_mx35j9s2_START -->
**Standard boundary.** Keep the existing decision service. Add an isolated form parser for the device-facing requests using the local `scope.addContentTypeParser` pattern. Keep authenticated `"lookup", "approve", "deny"` under `device.pair`. Update the public-route allowlist if a challenge route is added. [VERIFIED: apps/api/src/modules/personal-export/download.ts:89-114] [VERIFIED: apps/api/src/authz.int.test.ts:30-33,135-146] [VERIFIED: apps/api/src/modules/device/pairing.ts:312-315]
<!-- DATA_mx35j9s2_END -->

<!-- DATA_ik0aoqku_START -->
- Require HTTPS for deployment. Encode the public client's `client_id` in form POSTs. Match it on redemption, validate `grant_type=urn:ietf:params:oauth:grant-type:device_code` and `device_code`, reject duplicate parameters, and return `device_code`, `user_code`, `verification_uri`, `expires_in`, optional `verification_uri_complete` and `interval`. Display the code even with a deep link. Confirm the requesting machine and signed-in organization explicitly. Never approve on page load. [CITED: [RFC 8628 §§3, 5](https://www.rfc-editor.org/rfc/rfc8628.html#section-3)]
- Return OAuth token JSON with `access_token`, `token_type`, expiry and no-store/no-cache headers. Keep the bootstrap token short-lived, usable only to complete enrollment with proof of the precommitted key. Use flat OAuth errors. Wait the interval before polling, default five seconds, permanently add five seconds on `slow_down`, reduce frequency after timeouts, and stop on denial, expiration and other terminal responses. Current retry handling keeps the interval on network error. [CITED: [RFC 8628 §3.5](https://www.rfc-editor.org/rfc/rfc8628.html#section-3.5)] [CITED: [RFC 6749 §5](https://www.rfc-editor.org/rfc/rfc6749.html#section-5)] [VERIFIED: apps/local-runtime/src/pair.ts:158-170] `return { kind: "retry" } as const`
- Use the existing approval UI and one enrollment transaction for desktop and headless. The older typed-code route `"/devices/enroll"` also invokes `enrollWithCodeHash`. Migrate it to the same key-bound ceremony or make it a compatibility entry into that ceremony before retirement. Do not let a typed code mint an unrestricted bearer. Keep issuer login sessions separate from device authority. [VERIFIED: apps/api/src/modules/device/routes.ts:291-301] [VERIFIED: apps/desktop/src/main/index.ts:1365-1375] `token: res.deviceToken` [CITED: [Better Auth device authorization](https://www.better-auth.com/docs/plugins/device-authorization)]
<!-- DATA_ik0aoqku_END -->

**Proposed binding and lifecycle [ASSUMED] A1.** Define the following protocol in an ADR and use one test vector set across the daemon and server.

<!-- DATA_gztnygud_START -->
1. Generate and persist a protected Ed25519 key before starting. Bind the validated public key fingerprint and client ID to the pending request, show a matching checksum to both parties and carry that exact binding into the tenant enrollment. Derive owner and tenant solely from the signed-in approver. Require proof by the same key to finalize. Recheck current membership, pairing permission, unconsumed state and expiry in the conditional write. Bind one device ID and key generation atomically with audit. Test concurrent polls and a lost successful response. Allow a proven same-key recovery of the committed ID without reissuing the original grant or creating another device.
2. Keep `POST /api/v1/devices/token`. Obtain a fresh, unpredictable, expiring challenge, rate-limit before lookup and use uniform failures. Sign a domain-separated canonical byte sequence containing purpose, server-configured origin and audience, organization, device, key generation, challenge identifier, nonce and expiration. The server reconstructs those bytes and verifies only the stored key. Use an atomic, single-use claim shared across replicas for the HTTPS challenge. Recheck current device, key, owner and resolver before issuance. Fail closed on stale or unavailable state. [VERIFIED: docs/adr/0008-short-lived-jwts-for-websockets-and-device-link.md:63-66] [CITED: [proof replay considerations](https://www.rfc-editor.org/rfc/rfc9449.html#section-11.1)]
3. Keep issuer verification, `DEVICE_TOKEN_TTL_SECONDS = 600`, `typ: "device"` and `DEVICE_TOKEN_AUDIENCE = "ocw:device-link"`. Add the bound key ID and generation to strict claims, signing and verification return types. Validate them against the live tenant row on every guarded HTTP request. A confirmation claim identifies a key. Proving possession still requires verification. Do not claim replay protection for ordinary bearer HTTP requests solely from a key ID. Keep user, bootstrap, device and model-proxy validation mutually exclusive. [VERIFIED: apps/api/src/modules/identity/jwt.ts:25-25,126-148] [VERIFIED: packages/contracts/src/permissions.ts:656-656,675-683] [VERIFIED: apps/api/src/modules/identity/service.ts:118-126] [CITED: [RFC 7800 §3](https://www.rfc-editor.org/rfc/rfc7800.html#section-3)] [CITED: [RFC 8725 §3.12](https://www.rfc-editor.org/rfc/rfc8725.html#section-3.12)]
4. Authenticate the JWT before upgrading `"/runtime/ws"`. On this specific WSS connection issue a second single-use challenge, with a distinct purpose, fresh nonce, connection ID, selected protocol version and a digest of the presented JWT. Bind all prior identity fields. Reject early hello, application data, binary frames, duplicate proof, expiry during negotiation, wrong socket or replay. Install listeners synchronously and bound unauthenticated work and time. Consume the challenge once and check the row under lock **before** replacing the active socket, sending credentials, publishing online or accepting replay. [VERIFIED: apps/api/src/modules/device/link.ts:117-156,169-192,342-370] `helloDone = true` [VERIFIED: apps/api/src/modules/device/hub.ts:813-839,875-892,928-944] `this.links.set(device.deviceId, link)` [CITED: [Fastify WebSocket](https://github.com/fastify/fastify-websocket#attaching-event-handlers)] [CITED: [OWASP WebSocket security](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)]
5. Gate daemon initialization and replay on verified welcome, current connection and completed resume. Bind all asynchronous callbacks to the connection generation, including binary traffic and late command results. Refresh ahead of expiry through signed exchange and reauthenticate on the same connection or renew through the normal reconnect path. Use the existing grace interval to preserve running sessions. Stop authorizing work when proof expires. Always get a fresh proof on reconnect. Cancel pending work on stop or revocation. Rate-limit retries with backoff and stop retrying permanent revocation.
6. Audit key activation, replacement, recovery, refusal and revocation using IDs and bounded reason codes. Routine rotation requires current- and candidate-key proof over one rotation intent, a conditional generation increment, immediate invalidation of previous JWTs, challenges and sockets, and recoverable pending local key storage. Lost private key requires fresh signed-in owner approval and a fresh ceremony. Never let possession of an old bearer alone register a key. A revoked device stays revoked.
<!-- DATA_gztnygud_END -->

### DEV-03 · Project visible sessions, revoke across replicas

<!-- DATA_tfmkd8hu_START -->
- Reuse `"/devices"` with `"device.read"`, `viewerCan`, `lastSeenAt`, `runtimes`, `daemonVersion` and the existing `DeviceCard`. Keep the owner and team groups, clearly identify the authorized administrator view, and preserve the distinction between `"device.update"` and `"device.revoke"`. Do not hide previously usable shared devices or expose owner-only management data. [VERIFIED: apps/api/src/modules/device/routes.ts:119-166,190-213,304-325] [VERIFIED: apps/web/components/settings/devices-settings.tsx:189-211,235-243]
- Inside the Work Session module provide a batched, viewer-specific projection to Device via a public interface or injected callback. Start with `readableSessions`, filter through `"work_session.read"`, then group by device. Include only authorized count, ID, status and link to existing session detail. Keep administrator reads through the current audit path `"work_session.viewed_as_admin"`. Invalidate on lifecycle, audience, membership, module, revocation and reconnect events. Recheck on click and clear restricted cached results immediately. No session identifiers or totals on organization-wide device events. [VERIFIED: apps/api/src/modules/work-session/service.ts:436-453] [VERIFIED: apps/api/src/modules/work-session/routes.ts:418-435,592-622]
- Share `ACTIVE_STATES` exactly, `"provisioning"`, `"idle"`, `"running"`, `"waiting_approval"`, `"host_offline"`. Label offline as parked. Exclude `"completed"`, `"failed"`, `"archived"`. Preserve history where still readable, including previous grantees. [VERIFIED: apps/api/src/modules/work-session/states.ts:9-16] [VERIFIED: packages/contracts/src/session-events.ts:64-73] [VERIFIED: docs/adr/0030-shared-work-zone-projects-and-session-visibility.md:83-88] `as history`
- Serialize the existing `"/devices/:id"` deletion with enrollment, rotation and admission. Commit one revocation, binding invalidation and `"device.revoked"` audit before closing all local and remote sockets with `4403`. The existing branch closes locally **or** publishes remotely. Cover overlap across two API instances, including a socket waiting for proof. Use a shared current-generation check, post-commit broadcast and retryable reconciliation for missed notifications. Stale handlers must not change status, settle a command or disclose data. [VERIFIED: apps/api/src/modules/device/routes.ts:428-465] `invalidateUseBindings` [VERIFIED: apps/api/src/modules/device/hub.ts:644-649] `else await this.publishControl`
- Preserve separate failure semantics. Ordinary loss after grace moves to `"host_offline"`. Revocation fails ordinary active sessions with `"failed"` immediately. Reserved folders follow `finishFolder`, and absent daemon sessions follow `requeueUnstarted` and restart logic. A reconnect before grace must suppress the stale timer. [VERIFIED: apps/api/src/modules/work-session/service.ts:2188-2208,2263-2289] [VERIFIED: apps/api/src/modules/device/hub.ts:964-978,1500-1527] `lt(devices.lastSeenAt, disconnectedAt.toISOString())`
<!-- DATA_tfmkd8hu_END -->

### DEV-06 · Resolve individual actions before use

<!-- DATA_j0s0zg04_START -->
The following is a proposed maximum for explicit participant templates [ASSUMED] A2. The PRD lists `VIEW` through `FULL_CONTROL` with examples, and the roadmap names `Owner / Collaborator / Reviewer / Viewer`. Treat the exact preset membership and new suffixes as design proposals. [VERIFIED: docs/prd/PRD.md:1075-1116] [VERIFIED: .planning/ROADMAP.md:3128-3128]
<!-- DATA_j0s0zg04_END -->

| PRD grain | Resolver mapping | Owner | Collaborator | Reviewer | Viewer |
|---|---|:---:|:---:|:---:|:---:|
| VIEW | `work_session.read` | ✓ | ✓ | ✓ | ✓ |
| COMMENT | proposed `work_session.comment` | ✓ | ✓ | ✓ | – |
| PROMPT | `work_session.prompt` | ✓ | ✓ | – | – |
| STEER | proposed `work_session.steer`, prompt prerequisite | ✓ | ✓ | – | – |
| QUEUE | proposed `work_session.queue`, prompt prerequisite | ✓ | ✓ | – | – |
| REORDER_QUEUE | proposed `work_session.reorder_queue`, queue prerequisite | ✓ | – | – | – |
| CANCEL | proposed `work_session.cancel` for queued work, retain `work_session.interrupt` for a running turn | ✓ | – | – | – |
| APPROVE | `work_session.approve`, retain tool and sole-approver checks | ✓ | – | – | – |
| FILES_VIEW | proposed `work_session.files_view` | ✓ | ✓ | ✓ | – |
| FILES_REQUEST | proposed `work_session.files_request` | ✓ | ✓ | – | – |
| FILES_DOWNLOAD | proposed `work_session.files_download`, requires file view and a separate download grant | ✓ | ✓ | – | – |
| FILES_SHARE | proposed `work_session.files_share` | ✓ | – | – | – |
| DIFF_VIEW | proposed `work_session.diff_view` | ✓ | ✓ | ✓ | – |
| TERMINAL_VIEW | proposed `work_session.terminal_view` | ✓ | – | – | – |
| FULL_CONTROL | proposed `work_session.full_control`, no override of individual checks | ✓ | – | – | – |

The [PRD permission example](../../../docs/prd/PRD.md#29-work-zone-permissions) gives Alex prompt, queue, view and download access. In Scenario A, Alex and the owner both download one artifact. The Collaborator ceiling therefore admits a separately granted download. It conveys no download permission by itself. The resolver must also recheck the active session, the file audience, every higher-level restriction and any explicit denial at redemption. A share or a link alone cannot supply the missing grant.

<!-- DATA_8tikm1az_START -->
- Existing catalog entries include `"work_session.read"`, `"work_session.create"`, `"work_session.prompt"`, `"work_session.interrupt"`, `"work_session.approve"`, `"work_session.archive"`, `"work_session.configure"` and `"work_session.visibility"`. Existing queued edits and steering use `"work_session.prompt"`, and diff uses `assertReadable`. Maintain those checks when adding narrower ones. Protect configuration, archive, visibility and interrupt against an explicit read-only template even though the PRD matrix has no separate columns for them. [VERIFIED: packages/contracts/src/permissions.ts:33-44,53-54,91-95] [VERIFIED: apps/api/src/modules/work-session/routes.ts:742-751,826-835,939-958] [VERIFIED: apps/api/src/modules/work-session/steer.ts:21-24,44-47]
- Add the template as a server-loaded session fact. Intersect explicit template limits with role, relation and applicable allow grants **inside** the resolver before final prerequisites. Allow new actions only through reviewed explicit grants for eligible resources. Prevent old wildcard allows from silently granting them. A denied member action remains denied under full control. Compute dependent rights in dependency order so a denied parent cannot leave a residual child. Keep `onBehalfOf` intersection and denial explanations. [VERIFIED: apps/api/src/modules/organization/permissions/resolve.ts:305-396] `precondition`, `unmetPrerequisite` [VERIFIED: apps/api/src/modules/organization/permissions/policy.ts:470-501] `"work_session.visibility"`
- Preserve the default without an assignment. `STANDARD` includes `"work_session.prompt"`, while `const DEVELOPER: readonly Permission[] = [...STANDARD, "device.pair"]`. Preserve explicit allows and every upper-level deny. Extend the `"work_session.*"` module pattern, new action labels, surface, `DEVICE_GATED` and tests. Preserve device hygiene and historical reads. Update count and tail assertions intentionally, including `Permission.options.slice(99)` and `toHaveLength(102)` on this snapshot. [VERIFIED: packages/contracts/src/permissions.ts:298-315] [VERIFIED: packages/contracts/src/module-access.ts:34-52,136-143] [VERIFIED: apps/api/src/modules/organization/permissions/policy.ts:121-126,373-379] [VERIFIED: packages/contracts/src/permissions.test.ts:28-46]
- `"viewer"` is an audience relation. Avoid assigning a Viewer template to everyone in it. Preserve `"creator_left"` read/archive only, `"mcp_blocked"` hiding, the device owner's approval/archive relation and current session ownership through `created_by`. Keep `device.full_access` separate from session control, retaining organization policy, owner opt-in, cap, per-turn checks, sponsor and bot consent. A bot never approves. [VERIFIED: apps/api/src/modules/organization/permissions/policy.ts:32-44,253-282] [VERIFIED: docs/adr/0047-work-zone-session-ownership-and-agent-rename.md:51-59] [VERIFIED: apps/api/src/modules/device/access.ts:54-79] `deviceControllerFloor` [VERIFIED: docs/adr/0012-full-access-mode-and-shared-devices.md:24-31] [VERIFIED: docs/adr/0038-bot-work-zone-orchestration.md:27-30] `never approves`
<!-- DATA_8tikm1az_END -->

## Don't Hand-Roll

<!-- DATA_4240zhel_START -->
| Problem | Use | Reason |
|---|---|---|
| Signature and claim validation | Node cryptography and the current JWT verifier, with strict purpose-specific schemas | Keep Ed25519 algorithm selection explicit and isolate credential classes. [CITED: [Node 24 crypto](https://nodejs.org/docs/latest-v24.x/api/crypto.html)] [CITED: [JWT best practices](https://www.rfc-editor.org/rfc/rfc8725.html)] |
| Enrollment and liveness | `decideInTransaction`, `enrollWithCodeHash`, `DeviceHub` | Preserve decision rollback, cleanup, command replay and current-connection handling. [VERIFIED: apps/api/src/modules/device/pairing.ts:325-341,410-425] [VERIFIED: apps/api/src/modules/device/hub.ts:464-483,944-978] |
| Authorization | `sessionFacts`, `app.work_session_access`, `resolveEffectivePermissions` | Keep the single audience and denial policy, including live revocation. [VERIFIED: apps/api/src/modules/work-session/facts.ts:82-96] [VERIFIED: apps/api/src/modules/organization/permissions/resolve.ts:305-396] |
<!-- DATA_4240zhel_END -->

## Runtime State Inventory

Scope is the source tree and documented deployment shapes. Live accounts, service registrations, secret contents and release installations were outside this review.

<!-- DATA_63dstt1v_START -->
| Category | Evidence | Migration task |
|---|---|---|
| Stored data | `tokenHash: text("token_hash").notNull().unique()`, `"device_enrollments"`, `"device_commands"` [VERIFIED: packages/db/src/schema/app.ts:1679-1697,1927-1937,2992-3000] | Data and code. Expand first with public key, active generation and explicit unbound legacy state. Allow a null hash for signed devices. Constrain the valid combinations. Preserve IDs, grants, commands, projects and session history. Test upgrade, fresh install, RLS and rollback. Retire `app.lookup_device_token` after cutover. [VERIFIED: packages/db/src/tenant.ts:232-245] |
| Live service config | Pending `ocw:pair:` records and `"pending"`, `"approved"`, `"denied"` [VERIFIED: apps/api/src/modules/device/pairing.ts:42-44,95-109] | Version the pending state. Expire old ceremonies safely. Keep routing and reconnect across API replicas. No bulk Redis flush. |
| OS registrations | `systemd`, `LaunchAgent` and service account ownership [VERIFIED: docs/adr/0033-headless-work-zone-server.md:102-126] | Re-render units only when credential access changes. Inject service management under a temporary home for tests. Preserve updater handover, one daemon per account and non-root operation. |
| Secrets and environment | `"device-token"`, `"runtime.json"`, `OCW_DEVICE_TOKEN_FILE`, `OCW_DEVICE_TOKEN`, `encryptedToken` [VERIFIED: apps/local-runtime/src/enroll.ts:116-138] [VERIFIED: apps/local-runtime/src/config.ts:318-328] [VERIFIED: apps/desktop/src/main/config-store.ts:90-112] [VERIFIED: apps/desktop/src/main/daemon-launch.ts:91-91] | Local data migration. Protect key first. After confirmed cutover retire the application-managed old token, rotate externally managed references through their owner and remove obsolete injection. Keep private bytes out of renderer, arguments, environment, logs and child tools. |
| Build artifacts | `OCW_ACCEPT_LEGACY_DEVICE_TOKEN` defaults to `"true"`. The daemon on `res.status === 404` can `return deviceToken`. [VERIFIED: apps/api/src/config/env.ts:677-680] [VERIFIED: apps/local-runtime/src/daemon.ts:1392-1418] | Rebuild API, distributed runtime and desktop together with migration guidance, support fixtures, setup and doctor. Update the example environment and operator documentation. [VERIFIED: .env.example:96-100] [VERIFIED: docs/DEMO.md:191-195] `OCW_ACCEPT_LEGACY_DEVICE_TOKEN` |
<!-- DATA_63dstt1v_END -->

**Cutover proposal [ASSUMED] A1.** Ship compatible readers first. Distinguish older frame support from old credential acceptance. For an existing unbound device, require a fresh owner-approved ceremony targeting that exact device, tenant and new fingerprint. Block cross-owner, already-bound and revoked targets. Transition atomically, retire hash and previous generation, close old connections and verify reconnect before local cleanup. Give unupgraded clients an actionable upgrade or re-pair result. Remove raw socket admission, legacy exchange, automatic 404 fallback and the compatibility switch at phase exit. Rollback may return to a signed-capable build only. Never downgrade a bound record or restore deleted bearer authority.

<!-- DATA_3xlhz0s8_START -->
**Storage proposal [ASSUMED] A3.** Use a local signer contract with protected persistent storage. Desktop main can unwrap an encrypted key and transfer it once to the standalone daemon through a private inherited pipe. Reject unavailable storage and Linux `basic_text`. Make supervised startup independent of the legacy token variable. For headless Linux qualify encrypted systemd credentials in user and system service contexts. For a macOS service qualify restricted Keychain access through reboot and lock. Require a separately protected secret provider for other supervisors. Do not silently persist the private key as a mode-only file. Test permissions under the actual account, including whether coding children can access the credential. [VERIFIED: apps/local-runtime/src/daemon.ts:853-858] `OCW_DESKTOP_SUPERVISED` [CITED: [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)] [CITED: [systemd credentials](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec#LoadCredentialEncrypted=)] [CITED: [Apple Keychain ACLs](https://developer.apple.com/documentation/security/access-control-lists)]
<!-- DATA_3xlhz0s8_END -->

## Common Pitfalls

<!-- DATA_ozq8xs4b_START -->
1. **Authentication races.** The relay checks `revokedAt` at upgrade, then writes `status: "online"` during attach. Race revoke with every await, queued frame and binary receive. Check the current generation at the point of effect. [VERIFIED: apps/api/src/modules/device/auth.ts:28-40] [VERIFIED: apps/api/src/modules/device/hub.ts:875-925] [VERIFIED: apps/api/src/modules/device/link.ts:342-370]
2. **JWT consumers outside WSS.** Keep `deviceJwtOnly` and `authenticateDeviceJwt` consistent for file transfer, skills, local folders and browser sign-in. Test revocation and key replacement on all four families. [VERIFIED: apps/api/src/modules/work-session/file-transfer-routes.ts:85-92] [VERIFIED: apps/api/src/modules/work-session/skills-bundle-routes.ts:32-39] [VERIFIED: apps/api/src/modules/local-folders/device-routes.ts:12-19] [VERIFIED: apps/api/src/modules/work-browser/signin-routes.ts:52-61]
3. **False readiness.** Current `onOpen` sends initialization, drains the queue and sets `this.ready = true`. Welcome precedes `await this.handler?.onHello(device, hello)`. Reorder both sides together so neither peer waits for a message the other cannot send. [VERIFIED: apps/local-runtime/src/device-link.ts:224-239] [VERIFIED: apps/api/src/modules/device/hub.ts:928-961]
4. **Fixture drift.** `FakeDevice.exchange`, `pairDevice` and browser fixtures rely on existing enrollment. Upgrade shared fixtures before changing authentication defaults. Keep old-wire fixtures as compatibility and refusal tests. Never introduce a test-only authentication bypass. [VERIFIED: apps/api/src/testing-device.ts:42-65,110-110] [VERIFIED: apps/api/src/testing-workzone.ts:89-95] [VERIFIED: e2e/support/work-zone-device.ts:128-132] `"/api/v1/devices/enrollments"`
<!-- DATA_ozq8xs4b_END -->

## Code Examples

Use the Node Ed25519 primitive only after validating the enrolled public key, reconstructing the server's exact transcript and checking the single-use state. Test known-answer vectors and changed bytes. [CITED: [Node crypto verification](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback)] [CITED: [RFC 8032 §7.1](https://www.rfc-editor.org/rfc/rfc8032.html#section-7.1)]

<!-- DATA_l95nw9lo_START -->
```ts
import { verify, type KeyObject } from "node:crypto"
<!-- DATA_l95nw9lo_END -->

function matches(key: KeyObject, transcript: Buffer, signature: Buffer): boolean {
  return key.type === "public" && key.asymmetricKeyType === "ed25519"
    && verify(null, transcript, key, signature)
}
```

<!-- DATA_2m7dru9e_START -->
Reuse the list route's operation before grouping the resulting rows by device. [VERIFIED: apps/api/src/modules/work-session/routes.ts:422-429] `"work_session.read"`
<!-- DATA_2m7dru9e_END -->

<!-- DATA_9go59h56_START -->
```ts
const readable = await perms.filter(req, tx, rows, "work_session.read", (r) => r.facts)
```
<!-- DATA_9go59h56_END -->

## State of the Art

<!-- DATA_uwatcvo8_START -->
Preserve the accepted evolution. ADR-0008 introduced the short JWT and specified replacing the durable credential. ADR-0033 delivered the approval ceremony. ADR-0058 extended default Work Zone access to standard members while retaining `device.pair` for developers and above by default. ADR-0076 adds optional ordered shutdown. [VERIFIED: docs/adr/0008-short-lived-jwts-for-websockets-and-device-link.md:45-51,63-66] `ocw:device-link` [VERIFIED: docs/adr/0033-headless-work-zone-server.md:69-94] `device.pair` [VERIFIED: docs/adr/0058-work-zone-for-everyone-and-teams-in-view.md:61-72] [VERIFIED: docs/adr/0076-device-link-ordered-shutdown.md:16-30] `drain: 1`
<!-- DATA_uwatcvo8_END -->

## Environment Availability

<!-- DATA_1zhsmrjp_START -->
| Dependency | Observation | Remaining qualification |
|---|---|---|
| Developer tooling | [VERIFIED: read-only version probes and installed manifests] Node `v24.22.1`, pnpm `12.8.1`, Vitest `5.0.2`, Playwright `1.64.1`, Docker Engine `29.6.2`, Compose `v5.3.1` | Recheck frozen lock, images and capacity after integration. No install, build or suite run in this review. |
| Native stores | [VERIFIED: uname and command discovery] `Darwin arm64`, `launchctl`, `security` | Linux service managers, locked or unavailable stores, Windows protection and packaged launches remain unqualified. Use injected stores for development, then real platform proof before claiming protected unattended restart. |
<!-- DATA_1zhsmrjp_END -->

## Validation Architecture

### Test Framework

<!-- DATA_2brqz9zl_START -->
Root `"test": "vitest run"`, `"vitest": "5.0.2"`, `"@playwright/test": "1.64.1"`. Projects `"unit"`, `"integration"` and `"web"` have separate includes, and integration has `fileParallelism: false`. [VERIFIED: package.json:17-25,36-41] [VERIFIED: vitest.config.ts:4-41] The integration harness `startTestStack` uses real ephemeral services. [VERIFIED: apps/api/src/testing.ts:82-91]
<!-- DATA_2brqz9zl_END -->

### Phase Requirements → Test Map

Commands below target existing suites for extension. Their presence establishes coverage to preserve, without a pass or timing claim. Keep short unit tests independent of container startup.

<!-- DATA_n5uowwfb_START -->
| Requirement | Fast command, from root | Integration evidence and required additions |
|---|---|---|
| DEV-01 | `pnpm exec vitest run --project unit packages/contracts/src/contracts.test.ts apps/local-runtime/src/device-link.test.ts` | [VERIFIED: packages/contracts/src/contracts.test.ts:120-128] `rejects absolute host paths` [VERIFIED: apps/local-runtime/src/device-link.test.ts:184-221] `offline log`. Add paired endpoint, wrong version, feature absence, reconciliation, reordering, invalid direction, unknown native event and close-marker tests. |
| DEV-02 | `pnpm exec vitest run --project unit apps/local-runtime/src/pair.test.ts apps/desktop/src/main/config-store.test.ts` | [VERIFIED: apps/local-runtime/src/pair.test.ts:91-163] `slow_down` [VERIFIED: apps/api/src/modules/device/pairing.int.test.ts:367-435,587-669] `one device only`. Add form wire vectors, timeout, one-use races, key substitution, lost reply and takeover refusal. |
| DEV-03 | `pnpm exec vitest run --project web devices-settings.test.tsx` | [VERIFIED: apps/web/components/settings/devices-settings.test.tsx:105-168] `without accountSources`. Test visible counts, no hidden-count leak, disabled actions, admin open audit, last seen, stale cache withdrawal, cross-tenant denial and simultaneous revoke. |
| DEV-06 | `pnpm exec vitest run --project unit permissions.test.ts modules/organization/permissions/resolve.test.ts` | [VERIFIED: apps/api/src/modules/organization/permissions/resolve.test.ts:561-578] `device.pair` [VERIFIED: apps/api/src/modules/work-session/access.int.test.ts:237-377] `another organization's person has no facts on these sessions`. Exercise all 60 cells, each deny layer, rule order, template absence, revoked hosts and grants, departed creators, bot and human intersection, and read prerequisites. |
| DEV-04, DEV-05 | `pnpm exec vitest run --project unit project-path.test.ts` | [VERIFIED: apps/desktop/src/shared/project-path.test.ts:18-73] `refuses home, its ancestors and system roots` [VERIFIED: apps/api/src/workzone.int.test.ts:274-274,564-635] `redelivers unacked commands after a reconnect`. Keep relative paths, registered projects, nongit folders, offline queue and single-writer dispatch. |
<!-- DATA_n5uowwfb_END -->

### Wave 0 Gaps

<!-- DATA_q485elsu_START -->
- [ ] Record the merged migration tip and ADR-0076 endpoint revision. Capture synthetic compatibility fixtures for a pre-extension client, a new client and a server that cannot verify proof. Test both directions before unlocking Phase 9.
- [ ] Add fake time, injected signer, protected-store failures and real two-replica API fixtures with one database and Redis. Hold row locks across revoke, rotation, attach, command acknowledgement and terminal event. Assert exactly one effect, no stale acceptance, bounded retries and no sensitive output.
- [ ] Replace the positive legacy-token assertion at cutover with explicit refusal and fresh-approval migration cases. Retain `"a revoked device can neither obtain a device JWT nor connect with one minted before"` [VERIFIED: apps/api/src/device-link-auth.int.test.ts:103-156].
- [ ] Check clean and upgraded tenants, old credentials before and after transition, device ID continuity, inherited project links, process restart, mixed server versions, public-route declarations and every device-JWT endpoint.
<!-- DATA_q485elsu_END -->

### Sampling Rate

<!-- DATA_b75elho1_START -->
Run the relevant fast command per change. After each contract or identity change run `pnpm exec vitest run --project integration device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts`. Include the newly added suites, the integrated drain tests and every affected file, browser, skill, folder, steering and approval regression group. Use isolated synthetic accounts under the machine lock for `pnpm e2e headless-pairing.spec.ts work-zone-headless-server.spec.ts work-zone-shared-devices.spec.ts work-zone.spec.ts`. Exercise both widths and keyboard access. Run `pnpm verify` on the exact integrated tree before committing, and the release gate `pnpm gate:compose` on the appropriate release candidate. Record revision, commands, totals, skips and independent platform gaps. [VERIFIED: package.json:17-25] [VERIFIED: AGENTS.md:94-101,143-148] [VERIFIED: docs/adr/0033-headless-work-zone-server.md:143-151] `scratch`
<!-- DATA_b75elho1_END -->

## Security Domain

<!-- DATA_bzqioxen_START -->
`"security_asvs_level": 1`, `"security_block_on": "high"`, `"nyquist_validation": true`. [VERIFIED: .planning/config.json:20-25,47-49] Map against ASVS 5 chapters. Supplemental tests do not imply certification. [CITED: [OWASP ASVS index](https://cheatsheetseries.owasp.org/IndexASVS)] [CITED: [ASVS WebSocket requirements](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x13-V4-API-and-Web-Service.md#v44-websocket)]
<!-- DATA_bzqioxen_END -->

| ASVS chapters | Threat | Required test |
|---|---|---|
| V2, V4, V12 | Tampering, denial of service | WSS, bounded schemas, challenge limits, invalid direction, binary gating, invalid origins and protocol mismatch. |
| V6, V7, V9, V10, V11 | Spoofing, replay | Reject copied JWT without socket proof, expired and reused challenges, wrong audience, wrong key, old generation, cross-socket proof and missing protected storage. |
| V8 | Elevation and disclosure | Show a denied user cannot count, open or operate a hidden session. Check immediately after authorization changes. |
| V16 | Repudiation and disclosure | Persist attributable audit, including denied sensitive operations. Scan synthetic logs, telemetry and audit for credentials, proofs, user codes, absolute paths and prompt text. |

## Assumptions Log

| ID | Proposal needing validation | Risk |
|---|---|---|
| A1 [ASSUMED] | Architecture, binding and cutover use a scoped enrollment token, separate exchange and socket proofs, negotiated resume and an owner-confirmed upgrade. | API and daemon sequencing can strand an old installation. Pin vectors and the rollback boundary in a new ADR. |
| A2 [ASSUMED] | Exact preset membership and proposed grain names in the DEV-06 table. | A permissive template could expand control. Keep proposed defaults restrictive and verify every cell before activation. |
| A3 [ASSUMED] | The selected native storage and inherited pipe work across the target supervisors. | A locked store or service account change could prevent unattended reconnect. Qualify each native environment before enabling it. |

## Open Questions (RESOLVED)

The initial design keeps ordered shutdown on the existing negotiated Device Link. Both endpoints and
the drain regression in [ADR-0076](../../../docs/adr/0076-device-link-ordered-shutdown.md) must land
before [plan 01](08-01-PLAN.md). Record that exact combined revision there. [Plan 05](08-05-PLAN.md)
must measure the live migration tip and regenerate its additive successor from the same tree. At planning
time the combined migrations end at `20261216073900_chat_meetings_usage`, after delegation and sharing.
This observation does not authorize a migration on an operator database.

A service account is eligible only after it reopens its protected key after reboot while runtime children
remain unable to use that key. A locked or unavailable store keeps the device offline and the key out of
plaintext files. [Service storage](08-12-PLAN.md), [desktop handoff](08-16-PLAN.md) and the final
platform acceptance tests must record results by OS and supervisor. Unmeasured combinations stay
unqualified. The acceptance rule is fixed and the platform measurements are pending.

## Sources

<!-- DATA_j8mrbbv7_START -->
- **Repository primary evidence.** Line references above describe the inspected integration tree. The PRD and accepted ADRs govern where older traceability notes differ. [VERIFIED: AGENTS.md:9-9,108-109] `PRD is authoritative.`
- **External documentation, MEDIUM.** The linked RFCs, OWASP controls, platform manuals and Context7 results support the recommendations. Context7 used the Node 24 documentation, Electron 44.4.5, Fastify WebSocket 11.3.7 and Better Auth 1.7.7. The latter two are nearby references. Verify exact pinned behavior locally before depending on it. [CITED: [Node](https://nodejs.org/docs/latest-v24.x/api/crypto.html)] [CITED: [Electron](https://github.com/electron/electron/blob/v44.4.5/docs/api/safe-storage.md)] [CITED: [Fastify](https://github.com/fastify/fastify-websocket/blob/v11.3.7/README.md)] [CITED: [Better Auth](https://github.com/better-auth/better-auth/blob/v1.7.7/docs/content/docs/plugins/device-authorization.mdx)]
<!-- DATA_j8mrbbv7_END -->

## Metadata

<!-- DATA_58743ks9_START -->
Confidence is MEDIUM for stack guidance, architecture and pitfalls based on cross-checked documentation and direct source review. The GSD classifier returned `MEDIUM` for Context7 and verified web search. [VERIFIED: GSD classify-confidence provider outputs] Native readiness, proposed presets and migration behavior require the listed proofs. Refresh after the integration merge or by 2026-12-21, whichever comes first.
<!-- DATA_58743ks9_END -->
