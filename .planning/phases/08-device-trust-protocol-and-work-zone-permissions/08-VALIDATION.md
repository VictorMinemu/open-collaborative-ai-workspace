---
phase: "08"
slug: "device-trust-protocol-and-work-zone-permissions"
status: draft
nyquist_compliant: false
wave_0_complete: false
created: "2026-12-14"
---

# Phase 8 — Validation strategy

[Research and test inventory](08-RESEARCH.md#validation-architecture) identify coverage that already exists. The commands below are starting points for regression tests. The [local results](#protocol-handoff) identify the exact inputs tested in the first three waves.

## Test Infrastructure

- Vitest 5.0.2 uses the unit, web and integration projects in `vitest.config.ts`. API and migration tests use actual disposable PostgreSQL and Redis. Keep integration files serial.
- Use Playwright for the two browser widths and the isolated desktop harness for device behavior. Use synthetic tenants and identities. Keep pairing codes, signed challenges, keys and absolute paths out of all receipts, errors, screenshots and logs.
- Measure the first focused runs and separate queue time from execution time. A local unit result within 30 seconds is the feedback target. Reserve the slow gate for the integrated revision.

## Sampling Rate

Start each change with its failing assertion. Run its focused selection after the fix. At each wave boundary, run the affected selections together with the linked compatibility tests. After every identity or protocol change run
`pnpm exec vitest run --project integration device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts`
and the new suites, including device drain. Replay the affected file, browser, skill, folder, approval and steering journeys. Require the whole `pnpm verify` on the combined tree before a commit and before verification sign-off.

## Per-Task Verification Map

The 32 plans cover 80 tasks in 19 waves. Every task below links to its plan and exact verification instructions. Letters refer to the controls in this table. A local pass covers the specified test on a frozen candidate. Phase acceptance also requires the combined release checks below.

| Control | Requirement | Expected behavior | Existing fast selection |
| --- | --- | --- | --- |
| P | DEV-01 | Both endpoints agree on frames, capabilities and events. Preserve replay and ordered shutdown, reject unsupported versions and invalid directions. | `pnpm exec vitest run --project unit packages/contracts/src/contracts.test.ts apps/local-runtime/src/device-link.test.ts` |
| K | DEV-02 | Enrollment requires the approved key, tenant and device. Expiry, replay, substitution, revoke and failed storage grant nothing. | `pnpm exec vitest run --project unit apps/local-runtime/src/pair.test.ts apps/desktop/src/main/config-store.test.ts` |
| V | DEV-03 | Each viewer sees only authorized devices and sessions. Revocation ends live access and stale reads cannot restore it. | `pnpm exec vitest run --project web devices-settings.test.tsx` |
| R | DEV-06 | Each of four templates resolves all 15 actions through the existing resolver, including deny precedence, read prerequisites, actor and bot. | `pnpm exec vitest run --project unit permissions.test.ts modules/organization/permissions/resolve.test.ts` |
| C | DEV-04, DEV-05 | Preserve outbound-only reconnect, single execution, registered Git and non-Git projects, relative paths and redelivery. | `pnpm exec vitest run --project unit project-path.test.ts` |

### Task index

Include a Collaborator in the [permission matrix](08-06-PLAN.md) who can view a shared artifact and queue a prompt. Download must fail without a separate grant, succeed with the exact grant and fail again on an upper-level denial, loss of membership or withdrawal of the share. Repeat the sequence with a previously issued URL in the [artifact acceptance run](../../../docs/prd/PRD.md#scenario-a--multiplayer-coding).

| Task | Wave | Controls | Observable result | Check | Status |
| --- | --- | --- | --- | --- | --- |
| [08-01-01](08-01-PLAN.md) | 1 | P, V, C | Trace an existing device through the new package to owner revocation | Automated | Local pass |
| [08-01-02](08-01-PLAN.md) | 1 | P, V, C | Use the same entry point from the two production endpoints | Automated | Local pass |
| [08-01-03](08-01-PLAN.md) | 1 | P, V, C | Prove old wire compatibility and distribution | Automated | Local pass |
| [08-02-01](08-02-PLAN.md) | 2 | P, C | Advertise one installed adapter to a paired device card | Automated | Local pass |
| [08-02-02](08-02-PLAN.md) | 2 | P, C | Keep every discovery path and native fallback consistent | Automated | Local pass |
| [08-02-03](08-02-PLAN.md) | 2 | P, C | Prove the complete event vocabulary and producer boundary | Automated | Local pass |
| [08-03-01](08-03-PLAN.md) | 2 | P, C | Resume one connected host | Automated | Local pass |
| [08-03-02](08-03-PLAN.md) | 2 | P, C | Preserve omitted inventory and negotiated shutdown | Automated | Local pass |
| [08-04-01](08-04-PLAN.md) | 3 | P, C | Recover one lost event from the last committed cursor | Automated | Local pass |
| [08-04-02](08-04-PLAN.md) | 3 | P, C | Recover across clock rollback and queue pressure | Automated | Local pass |
| [08-04-03](08-04-PLAN.md) | 3 | P, C | Redeliver a command without inventing success | Automated | Local pass |
| [08-05-01](08-05-PLAN.md) | 4 | K, C | Upgrade an existing device in disposable PostgreSQL | Automated | Local pass |
| [08-05-02](08-05-PLAN.md) | 4 | K, C | Bind only the approved identity in one transaction | Automated | Local pass |
| [08-06-01](08-06-PLAN.md) | 4 | R | Restrict a Viewer on a real session resource | Automated | Local pass |
| [08-06-02](08-06-PLAN.md) | 4 | R | Resolve all sixty combinations under real policy constraints | Automated | Local pass |
| [08-07-01](08-07-PLAN.md) | 4 | V, C | Show one authorized running session to its device owner | Automated | Local pass |
| [08-07-02](08-07-PLAN.md) | 4 | V, C | Distinguish administrator, teammate and parked session views | Automated | Local pass |
| [08-08-01](08-08-PLAN.md) | 4 | K | Verify one key-bound enrollment proof | Automated | Local pass |
| [08-08-02](08-08-PLAN.md) | 4 | K | Separate enrollment, recovery, exchange, socket and rotation proofs | Automated | Local pass |
| [08-09-01](08-09-PLAN.md) | 5 | K | Approve one key-bound authorization request | Automated | Local pass |
| [08-09-02](08-09-PLAN.md) | 5 | K | Redeem the approved grant and activate one device | Automated | Local pass |
| [08-09-03](08-09-PLAN.md) | 5 | K | Recover a lost reply or upgrade the same device | Automated | Local pass |
| [08-10-01](08-10-PLAN.md) | 5 | R, C | Apply the matrix to trusted session facts | Automated | Local pass |
| [08-10-02](08-10-PLAN.md) | 5 | R, C | Prove deny precedence during access changes | Automated | Local pass |
| [08-11-01](08-11-PLAN.md) | 5 | V | Open a visible active session from its device | Automated | Local pass |
| [08-11-02](08-11-PLAN.md) | 5 | V | Withdraw cached sessions when authority changes | Automated | Local pass |
| [08-12-01](08-12-PLAN.md) | 5 | K | Restart a synthetic Linux service with its protected key | Automated | Provider doubles only |
| [08-12-02](08-12-PLAN.md) | 5 | K | Reopen a restricted macOS service credential | Automated | Provider doubles only |
| [08-13-01](08-13-PLAN.md) | 6 | K, C | Validate one generation-bound device token through the existing guard | Automated | Local pass |
| [08-13-02](08-13-PLAN.md) | 6 | K, C | Migrate every device signer caller without weakening token separation | Automated | Local pass |
| [08-13-03](08-13-PLAN.md) | 6 | K, C | Issue a fresh JWT exactly once across API replicas | Automated | Local pass |
| [08-14-01](08-14-PLAN.md) | 6 | K | Complete one protected terminal pairing | Automated | Local pass |
| [08-14-02](08-14-PLAN.md) | 6 | K | Approve an exact device and organization in Settings | Automated | Local pass |
| [08-14-03](08-14-PLAN.md) | 6 | K | Exercise both sides with a real owner | Automated | Local pass |
| [08-15-01](08-15-PLAN.md) | 7 | K, P, C | Prove possession on one real socket | Automated | Local pass |
| [08-15-02](08-15-PLAN.md) | 7 | K, P, C | Connect the production daemon and renew without losing work | Automated | Local pass |
| [08-15-03](08-15-PLAN.md) | 7 | K, P, C | Close expired and superseded authority | Automated | Local pass |
| [08-16-01](08-16-PLAN.md) | 8 | K | Pair a desktop with a protected pending key | Automated | Local checks only |
| [08-16-02](08-16-PLAN.md) | 8 | K | Show the public code and checksum through the checked preload | Automated | Local checks only |
| [08-16-03](08-16-PLAN.md) | 8 | K | Start the supervised daemon without a credential environment variable | Automated | Local checks only |
| [08-17-01](08-17-PLAN.md) | 8 | V, K, C | Revoke one live device across two API instances | Automated | Local pass |
| [08-17-02](08-17-PLAN.md) | 8 | V, K, C | Fence delayed events, commands and offline timers | Automated | Local pass |
| [08-17-03](08-17-PLAN.md) | 8 | V, K, C | Reject delayed browser, rename, settle and project callbacks | Automated | Local pass |
| [08-18-01](08-18-PLAN.md) | 8 | K, C | Diagnose and reuse a verified service identity | Automated | Local pass |
| [08-18-02](08-18-PLAN.md) | 8 | K, C | Run a signed service in isolated browser fixtures | Automated | Local checks only |
| [08-19-01](08-19-PLAN.md) | 9 | K, V, C | Exercise a real signed device in existing integration fixtures | Automated | Local pass |
| [08-19-02](08-19-PLAN.md) | 9 | K, V, C | Recheck the signed device before releasing a skills bundle | Automated | Local pass |
| [08-20-01](08-20-PLAN.md) | 9 | K, V | Commit one signed rotation across replicas | Automated | Local pass |
| [08-20-02](08-20-PLAN.md) | 9 | K, V | Resume interrupted rotation or require owner recovery | Automated | Local pass |
| [08-21-01](08-21-PLAN.md) | 10 | K, V, C | Fence file streams and browser sign-ins after device authentication | Automated | Local pass |
| [08-21-02](08-21-PLAN.md) | 10 | K, V, C | Bind folder claims and directed commands to live device authority | Automated | Local pass |
| [08-21-03](08-21-PLAN.md) | 10 | K, V, C | Reject delayed independent folder grants, reviews and writes | Automated | Local pass |
| [08-27-01](08-27-PLAN.md) | 10 | K, V, C | Recheck browser events and focus before publishing | Automated | Local pass |
| [08-27-02](08-27-PLAN.md) | 10 | K, V, C | Fence account usage, synchronization and sign-in | Automated | Local pass |
| [08-27-03](08-27-PLAN.md) | 10 | K, V, C | Bind workspace MCP calls and replies to the original link | Automated | Local pass |
| [08-22-01](08-22-PLAN.md) | 11 | K, V, C | Rehearse migration on one upgraded tenant | Automated | Local pass |
| [08-22-02](08-22-PLAN.md) | 11 | K, V, C | Verify the exact disposable candidate before local retirement | Automated | Local pass |
| [08-22-03](08-22-PLAN.md) | 11 | K, V, C | Require signed authentication even for old unbound devices | Automated | Local pass |
| [08-23-01](08-23-PLAN.md) | 12 | K, P, C | Retire legacy polling and verify the signed grant contract | Automated | Local pass |
| [08-23-02](08-23-PLAN.md) | 12 | K, P, C | Retire typed bearer enrollment and verify owner recovery | Automated | Local pass |
| [08-23-03](08-23-PLAN.md) | 12 | K, P, C | Retire the pre-tenant lookup on upgrade | Automated | Local pass |
| [08-24-01](08-24-PLAN.md) | 13 | K, P, C | Remove daemon downgrade and secret injection | Automated | Local pass |
| [08-24-02](08-24-PLAN.md) | 13 | K, P, C | Keep signed daemon clients working after credential retirement | Automated | Local pass |
| [08-25-01](08-25-PLAN.md) | 14 | P, K, V, C | Qualify the supervised desktop and issued daemon bundle | Automated | Local checks only |
| [08-25-02](08-25-PLAN.md) | 14 | P, K, V, C | Rehearse a protected headless service without reading credentials | Automated | Local checks only |
| [08-26-01](08-26-PLAN.md) | 15 | P, K, V, R, C | Revoke a signed running device through the owner and administrator UI | Automated | Local pass |
| [08-26-02](08-26-PLAN.md) | 15 | P, K, V, R, C | Publish only verified recovery instructions and close the local gate | Automated | Local checks only |
| [08-28-01](08-28-PLAN.md) | 16 | K, V, C | Reconnect the signed device before a fresh transfer and reject stale authority | Automated | [Local pass](08-28-SUMMARY.md) |
| [08-28-02](08-28-PLAN.md) | 16 | K, V, C | Check all 316 reviewed test names in 16 files on one frozen candidate | Automated | [Local pass](08-28-SUMMARY.md) |
| [08-29-01](08-29-PLAN.md) | 16 | K, V, C | Reopen the approved device key and separate control record after interrupted enrollment | Automated | [Local checks only](08-29-SUMMARY.md) |
| [08-29-02](08-29-PLAN.md) | 16 | K, V, C | Recognize the approved running release and reject an unrelated owner | Automated | [Local checks only](08-29-SUMMARY.md) |
| [08-30-01](08-30-PLAN.md) | 17 | K, V, C | Reach owner review through the verified Linux supervisor and issued CLI | Automated | [Local checks only](08-30-SUMMARY.md) |
| [08-30-02](08-30-PLAN.md) | 17 | K, V, C | Restrict management to the issued client and confirm four denials for the coding child | Automated | [Local checks only](08-30-SUMMARY.md) |
| [08-30-03](08-30-PLAN.md) | 17 | K, V, C | Disable automatic and manual daemon self-update before the protected service starts | Automated | [Local checks only](08-30-SUMMARY.md) |
| [08-31-01](08-31-PLAN.md) | 18 | K, V, C | Render and inspect the named system unit for the approved release | Automated | Pending |
| [08-31-02](08-31-PLAN.md) | 18 | K, V, C | Keep setup, service status and doctor on the same protected installation | Automated | Pending |
| [08-31-03](08-31-PLAN.md) | 18 | K, V, C | Keep the active writer attached until an administrator approves a verified idle handover | Automated | Pending |
| [08-32-01](08-32-PLAN.md) | 19 | P, K, V, C | Report a clean installer refusal only after the guest worker and cleanup succeed | Automated | Pending |
| [08-32-02](08-32-PLAN.md) | 19 | P, K, V, C | Reconnect the issued runtime with the same device, project and management authority | Automated | Pending |
| [08-32-03](08-32-PLAN.md) | 19 | P, K, V, C | Observe the full protected Linux journey through reboot, revocation and refused reconnect | Automated and operator | Pending |

The [local transition check](08-22-PLAN.md) required a signed-device rehearsal before retirement. The [current signed-only check](08-28-PLAN.md) must run again on changed inputs. Stale or incomplete evidence keeps acceptance open. Do not restore the retired fallback. The workspace owner must authorize any rollout outside these fixtures separately. Keep the slower browser, desktop, service and final repository checks at the wave boundaries specified in plans [11](08-11-PLAN.md), [14](08-14-PLAN.md), [18](08-18-PLAN.md), [25](08-25-PLAN.md), [26](08-26-PLAN.md) and [32](08-32-PLAN.md). Record unsupported platforms separately.

## Protocol handoff

On 14 December 2026, plans 08-01 through 08-04 covered eleven tasks in a separate local build. The candidate used the agent integration changes and migration tip `20261216073900_chat_meetings_usage`. The 30 changed paths include the shared protocol, the API, the runtime and the tests. The next migration was absent. Keep this result separate from acceptance of signed devices and from the repository check of the earlier agent work.

- **Compatibility and ordering.** An early MCP replay check incorrectly waited for an invalid event to advance the cursor. The new test waits for the ordered connection to drain, checks that the cursor stayed put and confirms the rejected payload is absent. All three replay cases passed. An approval test then observed idle HTTP state before its startup events reached the database. It now waits on the sending socket and checks the exact sequence before taking its baseline.
- **Integration.** One worker ran 319 tests in 31 files against disposable PostgreSQL and Redis in 371.14 seconds. All passed. A separate run on the final merged drain fixture passed all 23 cases in protocol, drain, event provenance and MCP replay in 31.64 seconds. The API typecheck passed. These selections overlap.
- **Distribution.** The macOS desktop build produced a 5,314,363-byte daemon with SHA-256 `5164654ecf52f432c03336f97fef98a3173e52bbed08b99d76e996e54d1f00e0`. The Linux API image produced a separate 5,359,713-byte daemon with SHA-256 `7450969165551785ecf21512adb4b3f7bc55ec5d474a6cbfcbe134de7ab4ac13`. In a non-root, read-only container with networking disabled, the image loaded both packages, checked schema identity, all 30 event names, frame direction and the Apache license, checked the daemon and runtime lock hashes and parsed the bundle. Neither build claims a release commit.
- **Inputs.** The API image used source digest `a06dca26eec4dc4e9e5f8f1ab104088abadc9dcd507fee999052b2ff11311cba`. The subsequent frozen candidate matched all 6,804 implementation files at digest `3773953789b265ab5ca09ad2a6051c88882d5f300700079de6edcbb60eefb4e2`. The only differences were the Follow-up editor, its component and browser tests and the browser archive permission test. Each digest covers sorted relative file names and the lowercase SHA-256 of each file, with a NUL after each name and digest. Planning notes, dependencies and private evidence are excluded.

The frozen candidate also passed the local runtime, desktop shared code, protocol, archive
and contract test selection. Vitest passed 2,331 checks in 366.60 seconds. A focused report
accounted for nine skips, four in the alternate Codex recording branch and five in the
headless Linux profile. The API, runtime, protocol, contracts and desktop typechecks all
passed. The complete set of 6,804 input hashes matched before and after the check.

Run the compatibility selection with one worker on the isolated profile. These are the filenames for the 31-file run.

```bash
pnpm exec vitest run --project integration --maxWorkers 1 \
  apps/api/src/{device-link-auth,workzone,authz,standard-workzone,testing-workzone}.int.test.ts \
  apps/api/src/modules/device/{protocol,capabilities,pairing,grants,resume,drain,compatibility,command-replay,device-projects,maintenance}.int.test.ts \
  apps/api/src/modules/work-session/{access,event-provenance,browser-approvals,browser-grant,file-transfer,folder-reconnect,skills-refresh,steer,usage-receipts,proxy-frames,mcp-replay,start,folder-session,bot-files}.int.test.ts \
  apps/api/src/modules/{local-folders/folder-command,work-browser/link}.int.test.ts
```

The replay window is process-local. Restart, overflow and missing evidence must lead to explicit reconciliation. Keep the browser, signed-device, physical storage and combined verification checks open.

## Device identity and signing

The local checks on 15 December 2026 UTC used isolated PostgreSQL and synthetic keys. The two sets below use the same pairing contract. Their test selections overlap.

- **Binding.** An upgrade initially failed because the existing test catalog lacked the new migration. The corrected catalog passed all 48 upgrade and schema checks. The new `20261216080000_device_identity` migration preserves the 98 earlier snapshots and leaves existing devices unbound. The final database run passed 130 checks in five files, followed by 16 binding and storage checks. Pairing, signing, project path and desktop configuration passed 60 checks. The nine-file digest is `a839f853802e6d15f4e7b981cc2481c1299bceb85bbfc4b7e1c9710af5015d2b`.
- **Signing.** The API and daemon share the byte representation and test vectors. Enrollment, recovery, exchange, socket and rotation use separate challenges. Tests reject a mismatched purpose, untrusted receipt, expired proof or incorrect JWT digest. The two proof suites and pairing contract passed 58 checks. The existing protocol and pairing controls passed 118. The seven-file digest is `fe71699e5e6ef55e0796b6764c5778f6c21be349b91c799abc3c72bc577e19a5`.

Reproduce the core groups on the frozen sources with a disposable database and one worker.

```bash
pnpm exec vitest run --project integration --maxWorkers=1 packages/db/src/device-identity.int.test.ts apps/api/src/modules/device/device-identity.int.test.ts
pnpm exec vitest run --project unit --maxWorkers=1 apps/api/src/modules/device/device-proof.test.ts apps/local-runtime/src/device-signer.test.ts packages/contracts/src/device-pairing.test.ts
```

DEV-02 remains open through actual grant approval and redemption, live admission and revocation, recovery, credential storage and platform qualification.

## Combined device and checkout checks

The frozen selection covered 08-01 through 08-05, 08-08 and 09-01. All 6,818 implementation files
matched SHA-256 set `6b90b19e8192302da0da13c5e60a886a2e53c27a50b0f6e0293aa43616366813` before and after testing.
The API, contracts, protocol, database, daemon and desktop typechecks passed.
One worker passed all 639 selected unit checks and all 398 database checks in 36 integration files.
The database run took 442.34 seconds. It adds both device identity files, the upgrade suite,
the checkout trace and the existing per-viewer field suite to the original protocol selection.
Counts include earlier coverage.

The resolver was checked separately on the eight-file 08-06 set
`e62b4291ec738b0920a56f82d3782c6ea3255864bcdbfa42dff1c68cb6da38fc`.
The five-file selection passed 322 tests including all 60 template and action combinations.
A regression initially allowed an acting bot to gain a download unavailable to one principal.
The resolver now checks both independently against the same session, file and exact grant.
Real per-request resource construction, membership changes and revocation remain in 08-10.

The 08-07 projection showed only authorized active session IDs and status. The six-file database
selection passed 61 tests after a department fixture correction. The API distinguishes an unavailable
count from a known zero, and separately audits an administrator opening the session. With 08-06
and 08-07 included, all 6,822 source hashes matched the frozen set
`712417f48b30acb5839acc6fba1a693fb10f30000b4267f7128ac8b34a2a4ddc` before and after 712 unit cases in 16 files and the six typechecks.
Importing the hub directly in a separate distribution test exposed a cycle through the device routes.
The joint repair uses the existing access projection for maintenance. Its integration checks and
the interactive Settings coverage in 08-11 are tracked separately.

## Wave 0 Requirements

- [ ] Record the merged migration tip and ordered-shutdown behavior. Add paired old and new client/server fixtures and refused unsupported proofs.
- [ ] Inject time, signing and protection failures. Use two real API instances with shared PostgreSQL and Redis for enrollment, rotation, revoke, command acknowledgement and terminal event races. Assert the effect count and release held transactions on every exit.
- [ ] Exercise new and upgraded tenants. Preserve device IDs and project associations across approved migration, reject legacy-only credentials at cutover, and check each authenticated transport after revoke and restart.
- [ ] Check route inventory, authorization, logs and failure artifacts with synthetic markers. Prove a live positive control before every visibility-loss assertion.

## Devices, permissions and session recovery

On 15 December 2026 the coordinator checked separate, frozen integrations. Counts for different builds overlap. Each source digest uses the same relative-path and file-hash method as the protocol handoff above.

- **Pairing and session rights.** The enrollment checks used a single live request and separate purpose-bound challenges. A first session trace lost its trusted context. A later attempt allowed reuse of a removed grant. The fixed trace passed twice. Session, steering and browser controls passed 72 cases, sponsor and consent checks passed 53, and the resolver and contract selection passed 311. The combined worker then passed 450 integration cases in 39 files on source `92d7effac3cccd95da9bb37f018c177b6c728f9cd99790a051dfc91b82665b65`. These are point-in-time results. Queue dispatch after a policy change has a separate regression in 09-02.
- **Device settings.** After a failing stale-reader control, the 177 focused checks and both client typechecks passed. On source `699679706dd34938aa4d24aeccb9479875070c0782aab40e6ba6255b363b4d97`, the isolated runner passed `device-trust` and `work-zone-shared-devices` on desktop and phone, with one setup and no skips in 32.875 seconds. The scenarios exercised navigation, removal while an earlier read was pending, focus recovery and audit on an administrator's session access. They used a synthetic device.
- **Service credentials.** The 176 checks use a restricted provider interface and synthetic protected stores. A locked handle can no longer sign. A missing provider cannot silently claim protection. Real systemd and LaunchAgent custody, restart and separation from child processes remain open.
- **Token exchange.** The focused signer and challenge selection passed 43 cases twice. On source `950dbaf1daeac661fc7d00c3ae0f384f348d5a829f821f8811bdca7987028cbd` the six typechecks and 782 unit tests in 19 files passed. This result does not authorize retirement of legacy connections.

## Pairing, expiry and restart on the integrated branch

The 15 December local integration used isolated synthetic organizations and no live provider. A corrected
fixture gave the second tenant its own principal. The two database selections then passed 75 and 113 cases.
The headless pairing run passed five cases on each viewport. Device trust, shared devices and Work Zone
passed three more on each. Each group completed its own setup. These results predate the new signed
service fixture. The socket and daemon integration passed 150 checks in 12 files on its next frozen build.

The [desktop identity tests](08-16-PLAN.md) included the renderer and simulated operating system stores.
The [standalone service checks](08-18-PLAN.md) included two full restarts of the same synthetic installation,
eight signed challenges and two socket proofs. The 588-test compatibility run passed after restoring the CLI
handover control. Replay both web projects with the new service and verify native credential stores on
their supported systems before closing DEV-02.

### 08-17 · Device authorization during live work

The final local run passed 139 checks in 12 files after an earlier 106-case pass. It covered two API listeners, command acknowledgments, events and browser operations. The owner, connection and permission checks repeat after waits. The local results precede verification of the combined source.


## Signed clients and key rotation

The [client and bundle selection](08-19-SUMMARY.md) passed 110 checks across eight suites with a single worker. Six regressions first showed a previously authorized download reaching the response after withdrawal or detachment. The final decision uses the same session, digest and device after the storage read. The rotation work in [08-20](08-20-SUMMARY.md) passed 1,158 offline, 105 database and 48 web checks. Installed-client and physical recovery evidence remains separate.


### Late device messages on 15 December

All 158 cases in the three groups passed on real PostgreSQL and Redis, plus 74 existing device, Work Zone and permission checks. The original connection is rechecked after waiting for an independent API replica. The browser tracer ran again with the additional orderings. Pool expiry and routine link cleanup keep their own lifecycle. TypeScript, Biome and 12 offline rules passed. The [08-27 local record](08-27-SUMMARY.md) identifies the source before the separate 09-15 negotiation merge. The combined release still needs verification.

### File and folder transfers on 15 December

[08-21](08-21-SUMMARY.md) passed three overlapping integration selections of 108,
31 and 45 cases, and 91 identity and compatibility cases. The standalone startup
regression and adjacent reads passed 38 cases. All seven scratch repository checks
passed. The later integrated desktop proof remains independent.


### 08-22 local upgrade and compatibility retirement

All 279 rehearsal cases passed before the server changed its admission
policy. The post-retirement run passed 297 cases, followed by 297 on the
final fixture revision `b7f1ea77ef78ad9b4b47e34c8bcebeff8277210b0b7aa90f912729c22d6812f0`. Both passes verified all 16 files.
The additional Work Zone and protocol batches passed 92 and 103 cases.
The combined graph `1e05285a8d7869414c5522066a398ad885a19a0de6ccfc5461c4decb7a4adce4` includes the device hub and link merges.
No operator deployment or migration of a persistent database was run.

### 08-23 polling, enrollment and upgrade

All 54 polling checks, 62 typed and recovery checks, 119 related units and
127 migration and isolation cases passed. The identity and drain sample
passed 92. Another 68 covered recovery, power and adjacent consumers.
The signed-only retirement command verified 297 cases across 16 files on
the final revision `609a1f2ff7a726e9b09ed8e7a16a188203e144886943258e3f61a4d1b70dcc94`. Graph `a03212c730358389a1314b98f2ae43ee5712c664b5e615c868e8e291790dc245` includes the
typed terminal change. All database exercises used disposable installs.

### 08-24 signed runtime and reconnect

The first four suites passed 306 cases twice. The combined runtime and
contract selection passed 627 in 18 files with no skips.
All 92 identity, access, session and drain cases passed on disposable
services. The runtime and E2E typechecks passed. The candidate digest after
this change is `d7bc3d5f67a6af323fb8bbdb199ae5a03ba7d61d0d8ef3302c338dd8426e6198`. The desktop and installed service profiles
remain separate in 08-25.

### 08-25 desktop restart and Linux installation

The supervised development desktop recovered its identity, two project connections
and private folder channel after a process restart. Both focused runs passed 94 tests.
The setup, doctor and fixture checks passed 119. The real installer selected the
Linux companion and refused enrollment without a qualified protected provider.
The proof returned 78. The service workflow beyond that point, actual protected
stores and other native hosts remain open. Source `2a1fe7afd6ef8833ebc57813f0d77546e5d06a308e407f22853bb8e7dd4aee91`.

### 08-26 Live device removal and upgrade guidance

The two signed removal journeys and six transport regressions passed 40
application cases and six setups in 470.54 seconds
on one web build. The first owner and a separate administrator each
removed an active device. The tests require a real process exit and the
loss of the active session. The replica, route and transport groups passed
178 integration tests on the disposable stack. Enrollment limits remained
unchanged. The setup and upgrade guidance is covered by ten setup tests.

[The measured results](08-26-SUMMARY.md) belong to the candidate
`76eeb535a1dc31fb3bbff3f08d6c73a1cd8e292927efaefec982f59b02da3a9a`. This record keeps the installed service check from
08-25 and the separate local verification and release gates open.

### 08-26 Combined browser repeat

The independent repeat on 15 December 2026 passed all 40 application
cases, 20 desktop and 20 phone. Six clean setups used the same production
web build `EYUGtTtx6ZJxdcQMRxDNV`. The reports contain 2,111 assertions.
The source digest was `76eeb535a1dc31fb3bbff3f08d6c73a1cd8e292927efaefec982f59b02da3a9a`. This repeat covers the Work Zone
browser journeys. The installed service, desktop host and release checks
retain their own results.

### 08-28 Signed transfer recovery and post-retirement inventory

On 17 December 2026 the [local check](08-28-SUMMARY.md) passed all 316 tests
in 16 files without skips or retries. The signed device reconnected to the
original session before the fresh transfers succeeded. Stale operations
remained denied. The checker matched the reviewed names and the same source
digest before and after the run, `ffe51800de1a8cf490731b84d61cf435ca1997df7c721fc493996489ace7629b`.
This evidence for [outcome 13](08-VERIFICATION.md#coverage-and-evidence)
applies to those inputs only. The earlier 279 and 297 results remain historical.

### 08-29 Device custody and running release

The [integrated software check](08-29-SUMMARY.md) passed 96 tests in six
suites in 4.58 seconds without skips or retries. A fresh provider reopened the
same candidate after interruption. The owner check used the approved running
release even when the account pointed to another build. Custody and leases
were synthetic. The runtime typecheck and Biome passed. The integrated
manifest covered 7,248 paths at `eb33abe8b800679360cd461e29fb93993150fc99a4ddac90892860cfb3ee0adf`.

### 08-30 Supervised management on 18 December 2026

The [supervisor checks](08-30-SUMMARY.md) exercised a real inherited connection,
both rotation roles, grant loss during a call and a same-user coding child.
The combined runtime selection passed 552 tests in eleven files. The policy
and credentials came from local fixtures.

The [service integration](08-31-PLAN.md) and [qualification checks](08-32-PLAN.md)
remain pending. The Docker guest must
refuse enrollment before a pairing request. Only an exact unavailable marker
with a passing worker, hooks and cleanup yields exit 78. Any other result
yields exit 1. This negative control and the separate distributed software
restart cannot establish native protection.

## Manual-Only Verifications

| Requirement | Behavior | Procedure |
| --- | --- | --- |
| DEV-02 | Platform-protected key access and recovery | On each supported packaged platform, pair a disposable device, restart, exercise locked or unavailable storage, then revoke and enroll again. Record platform and outcomes only. Keep untested platforms open. |
| DEV-02, DEV-03 | Independent Linux service qualification | Follow [08-32 task 3](08-32-PLAN.md) on an administrator-provisioned disposable native host under [ADR-0100](../../../docs/adr/0100-linux-service-device-provider.md). Observe interrupted enrollment, the same device and exact project across restart and unattended reboot, administrator handover, recovery, all four coding-child denials, sharing, a session, browser use, archive, live revocation, refused reconnect and cleanup. Keep [outcome 12](08-VERIFICATION.md#coverage-and-evidence) and DEV-02 open if any observation is missing or fails. Release review remains separate. |

## Validation Sign-Off

- [ ] All tasks have an automated check or an explicit prerequisite. No three successive tasks lack automation.
- [ ] Every missing fixture exists and all checks terminate without watch mode.
- [ ] Record measured feedback latency, expected skips, browser and native outcomes, and combined verification against the exact source.
- [ ] Audit before setting `nyquist_compliant` and `wave_0_complete`.

Approval remains pending.
