---
phase: "09"
slug: "desktop-shell-and-adapter-hardening"
status: draft
nyquist_compliant: false
wave_0_complete: false
created: "2026-12-14"
---

# Phase 9 — Validation strategy

[Research and test inventory](09-RESEARCH.md#validation-architecture) describe the baseline. Each local pass refers to an identified source set. End-to-end and platform qualification require their own evidence.

## Test Infrastructure

Use the Node version in `.nvmrc` and the workspace pnpm pin. Select unit, web and integration projects through [Vitest](../../../vitest.config.ts). Run database suites against a disposable PostgreSQL and Redis project, with one worker and synthetic organizations. Confirm engine, available disk, ports, runner profile and source revision before starting a browser or native check. Preserve existing isolation and the shared machine lock.

## Sampling Rate

Run a failing focused assertion before its change, then that selection and the affected callers after the change. Aim for a 30-second unit feedback cycle and record actual timings separately from queue and startup. At each wave boundary exercise both sides of any changed contract and combine the affected regression groups, including new test files. Run `pnpm verify` on the exact combined sources before committing or marking verification complete.

## Per-Task Verification Map

Use the [baseline test commands](09-RESEARCH.md#validation-architecture) for each requirement. Keep the following additional observations in the same regression group.

| Requirement | Required observation |
| --- | --- |
| RUNTIME-05 | Extend captured options across every cap, downgrade, opt-out, taint and reconnect. Separately qualify legal, approved real CLI behavior. |
| RUNTIME-08 | Pin base and preserve changing HEAD across restart. Test legacy, unborn, linked and path containment projections. |
| RUNTIME-10 | Add process races and offer confirmation to the daemon and API tests. Prove exactly one writer and a genuinely independent second tree. |
| DESK-01 | Add packaged route and resource network accounting across every window. Test blocked remote HTML, session switch, preview and offline recovery. |
| DESK-02 | Add real local transport tests on each platform. Reject wrong proof, stale generation, omitted reply ID, invalid role, wrong account and replays before effects. Test adoption and explicit stop. |
| DESK-04 | Add signed artifact checks, strong and locked storage, fuse readback and installed upgrade with recoverable failure. Keep a separate manual deb result. |
| DESK-05 | Add deterministic power and current-link tests. Real sleep with one live turn, queued follow-up and pending approval must retain one PID and one execution per intent. |

### Task coverage

Run each plan's exact check before recording the result. A pending platform check keeps its qualification open.

| Task | Wave | Controls | Observable result | Check | Status |
| --- | --- | --- | --- | --- | --- |
| [09-01-01](09-01-PLAN.md) | 1 | RUNTIME-05, RUNTIME-08, RUNTIME-10, DESK-05 | Run one authorized prompt on a real checkout | Automated | Local pass |
| [09-01-02](09-01-PLAN.md) | 1 | RUNTIME-05, RUNTIME-08, RUNTIME-10, DESK-05 | Recover a lost receipt without relaunching | Automated | Local pass |
| [09-02-01](09-02-PLAN.md) | 2 | RUNTIME-05 | Lower a queued turn when the author loses a grant | Automated | Local pass |
| [09-02-02](09-02-PLAN.md) | 2 | RUNTIME-05 | Keep agent, shared-device and private-folder restrictions intact | Automated | Local pass |
| [09-03-01](09-03-PLAN.md) | 2 | RUNTIME-05 | Capture Claude Code launch and downgrade options | Automated | Local pass |
| [09-03-02](09-03-PLAN.md) | 2 | RUNTIME-05 | Clear sticky Codex authority on every override | Automated | Local pass |
| [09-03-03](09-03-PLAN.md) | 2 | RUNTIME-05 | Reconcile the policy register and qualification evidence | Automated and manual | Local checks only |
| [09-04-01](09-04-PLAN.md) | 2 | RUNTIME-10 | Contend from two processes for one physical directory | Automated | Local pass |
| [09-04-02](09-04-PLAN.md) | 2 | RUNTIME-10 | Ship and verify the same lock helper on every launch path | Automated and manual | Local checks only |
| [09-04-03](09-04-PLAN.md) | 2 | RUNTIME-10 | Bind each checkout executable to its served runtime revision | Automated | Local pass |
| [09-05-01](09-05-PLAN.md) | 3 | RUNTIME-08, RUNTIME-10 | Upgrade a real session without manufacturing Git history | Automated | Local pass |
| [09-05-02](09-05-PLAN.md) | 3 | RUNTIME-08, RUNTIME-10 | Accept the first matching admission on the current peer | Automated | Local pass |
| [09-05-03](09-05-PLAN.md) | 3 | RUNTIME-08, RUNTIME-10 | Negotiate admission evidence on the current Device Link | Automated | Local pass |
| [09-06-01](09-06-PLAN.md) | 3 | DESK-01 | Render the real login view from packaged assets | Automated | Local pass |
| [09-06-02](09-06-PLAN.md) | 3 | DESK-01 | Serve only the local sign-in route in an isolated Electron session | Automated | Local pass |
| [09-06-03](09-06-PLAN.md) | 3 | DESK-01 | Build and launch an exact disposable directory package before cutover | Automated | Local pass |
| [09-08-01](09-08-PLAN.md) | 3 | RUNTIME-05 | Exercise the actual restricted path without a provider | Automated | Local pass |
| [09-08-02](09-08-PLAN.md) | 3 | RUNTIME-05 | Remove unavailable modes from every live selector | Automated and manual | Local checks only |
| [09-38-01](09-38-PLAN.md) | 3 | RUNTIME-10 | Serve a macOS helper from a Linux API image | Automated | Local pass |
| [09-38-02](09-38-PLAN.md) | 3 | RUNTIME-10 | Install the verified host companion before first launch | Automated | Local pass |
| [09-38-03](09-38-PLAN.md) | 3 | RUNTIME-10 | Upgrade a service across the companion protocol boundary | Automated and manual | Local checks only |
| [09-07-01](09-07-PLAN.md) | 4 | DESK-02, DESK-04 | Reopen the protected device without silently pairing again | Automated | Local checks only |
| [09-07-02](09-07-PLAN.md) | 4 | DESK-02, DESK-04 | Give local management its own protected generation | Automated and manual | Local checks only |
| [09-09-01](09-09-PLAN.md) | 4 | RUNTIME-08, RUNTIME-10 | Create a distinct branch at the approved commit | Automated | Local pass |
| [09-09-02](09-09-PLAN.md) | 4 | RUNTIME-08, RUNTIME-10 | Recover the original base without substituting the parent | Automated | Local pass |
| [09-09-03](09-09-PLAN.md) | 4 | RUNTIME-08, RUNTIME-10 | Advertise and consume checkout capability on both daemon callbacks | Automated | Local pass |
| [09-11-01](09-11-PLAN.md) | 4 | DESK-01 | Sign in through the configured API without a remote page | Automated | Local pass |
| [09-11-02](09-11-PLAN.md) | 4 | DESK-01 | Exercise renewal, WebSocket proof and sign-out against the real server | Automated | Local pass |
| [09-17-01](09-17-PLAN.md) | 4 | DESK-02 | Bind one private Unix socket or Windows named pipe | Automated | Local pass |
| [09-17-02](09-17-PLAN.md) | 4 | DESK-02 | Resolve the same protected address from desktop and daemon | Automated and manual | Local checks only |
| [09-17-03](09-17-PLAN.md) | 4 | DESK-02 | Win the installation lock before any daemon cleanup | Automated | Local pass |
| [09-10-01](09-10-PLAN.md) | 5 | DESK-02, DESK-04 | Run the standalone runtime with no system Node | Automated | Local pass |
| [09-10-02](09-10-PLAN.md) | 5 | DESK-02, DESK-04 | Remove packaged helper and verifier dependencies on Electron’s executable | Automated | Local pass |
| [09-12-01](09-12-PLAN.md) | 5 | RUNTIME-10 | Fence writes and release on matching retirement only | Automated | Local pass |
| [09-12-02](09-12-PLAN.md) | 5 | RUNTIME-10 | Recover safely when a daemon dies with live descendants | Automated and manual | Local checks only |
| [09-18-01](09-18-PLAN.md) | 5 | DESK-02 | Exchange status over a mutually authenticated real socket | Automated | Local pass |
| [09-18-02](09-18-PLAN.md) | 5 | DESK-02 | Reject cross-role commands and forged answers on every operation | Automated | Local pass |
| [09-23-01](09-23-PLAN.md) | 5 | DESK-01 | Choose a project and open its session locally | Automated | Local pass |
| [09-23-02](09-23-PLAN.md) | 5 | DESK-01 | Read and send in a real conversation after switching views | Automated | Local pass |
| [09-13-01](09-13-PLAN.md) | 6 | RUNTIME-08 | Read the admitted checkout after a later commit | Automated | Local pass |
| [09-13-02](09-13-PLAN.md) | 6 | RUNTIME-08 | Bound and sanitize both Git projections | Automated | Local pass |
| [09-19-01](09-19-PLAN.md) | 6 | DESK-02 | Execute one granted tool and reject every management attempt | Automated | Local pass |
| [09-19-02](09-19-PLAN.md) | 6 | DESK-02 | Constrain the workspace relay and private worker | Automated | Local pass |
| [09-24-01](09-24-PLAN.md) | 6 | DESK-01 | Reach every allowed module without a remote document | Automated | Local pass |
| [09-24-02](09-24-PLAN.md) | 6 | DESK-01 | Ship fonts, styles, workers and binary resources locally | Automated | Local pass |
| [09-30-01](09-30-PLAN.md) | 6 | DESK-04 | Validate one signed artifact with an independent test key | Automated | Local pass |
| [09-30-02](09-30-PLAN.md) | 6 | DESK-04 | Produce matching metadata from final deliverables | Automated and manual | Local checks only |
| [09-14-01](09-14-PLAN.md) | 7 | RUNTIME-08 | Reject a response whose viewer or device lost authority | Automated | Local pass |
| [09-14-02](09-14-PLAN.md) | 7 | RUNTIME-08 | Show the two revisions without losing privacy on refetch | Automated | Local pass |
| [09-25-01](09-25-PLAN.md) | 7 | DESK-01 | Open a cookie-free file preview in a packaged session | Automated | Local pass |
| [09-25-02](09-25-PLAN.md) | 7 | DESK-01 | Admit one protected desktop parent for the isolated viewer | Automated | Local pass |
| [09-25-03](09-25-PLAN.md) | 7 | DESK-01 | Keep the separate mini-app renderer unprivileged | Automated and manual | Local checks only |
| [09-15-01](09-15-PLAN.md) | 8 | RUNTIME-10, RUNTIME-08 | Park a genuine busy result before the failure branch | Automated | Local pass |
| [09-15-02](09-15-PLAN.md) | 8 | RUNTIME-10, RUNTIME-08 | Confirm a separate copy or retry the original checkout | Automated | Local pass |
| [09-16-01](09-16-PLAN.md) | 9 | RUNTIME-10 | Offer a separate copy for a known occupied checkout | Automated | Local pass |
| [09-16-02](09-16-PLAN.md) | 9 | RUNTIME-10 | Restore a delayed choice in the existing session | Automated | Local pass |
| [09-20-01](09-20-PLAN.md) | 9 | DESK-02, DESK-04 | Read authenticated service status from the headless CLI | Automated | Local pass |
| [09-20-02](09-20-PLAN.md) | 9 | DESK-02, DESK-04 | Keep setup, doctor and ownership probes authenticated | Automated | Local pass |
| [09-20-03](09-20-PLAN.md) | 9 | DESK-02, DESK-04 | Require proofs on every supervised management call | Automated | Local pass |
| [09-27-01](09-27-PLAN.md) | 9 | DESK-05 | Observe a short sleep before disconnect grace expires | Automated | Local pass |
| [09-27-02](09-27-PLAN.md) | 9 | DESK-05 | Reconcile queued and waiting sessions without a false failure | Automated | Local pass |
| [09-21-01](09-21-PLAN.md) | 10 | DESK-02, DESK-05 | Adopt an authenticated survivor before reaping | Automated | Local pass |
| [09-21-02](09-21-PLAN.md) | 10 | DESK-02, DESK-05 | Expose an explicit stop and one truthful status | Automated and manual | Local checks only |
| [09-22-01](09-22-PLAN.md) | 11 | DESK-02, DESK-05 | Retire the anonymous channel without stopping ordinary work | Automated | Local pass |
| [09-22-02](09-22-PLAN.md) | 11 | DESK-02, DESK-05 | Restore private operations through a safe idle relaunch | Automated | Local pass |
| [09-26-01](09-26-PLAN.md) | 12 | DESK-01 | Load the package in all four window roles | Automated | Local checks only |
| [09-26-02](09-26-PLAN.md) | 12 | DESK-01 | Revoke stale native actions during offline retry and workspace switch | Automated and manual | Local checks only |
| [09-26-03](09-26-PLAN.md) | 12 | DESK-01 | Complete onboarding and quick chat with the web host unavailable | Automated | Local checks only |
| [09-28-01](09-28-PLAN.md) | 13 | DESK-05, DESK-02, RUNTIME-10 | Suspend and reconnect the signed daemon without stopping it | Automated | Local checks only |
| [09-28-02](09-28-PLAN.md) | 13 | DESK-05, DESK-02, RUNTIME-10 | Reopen the original project from a restarted shell | Automated and manual | Local checks only |
| [09-29-01](09-29-PLAN.md) | 13 | DESK-04, DESK-01, DESK-02 | Inspect a hardened packaged executable before signing | Automated | Local checks only |
| [09-29-02](09-29-PLAN.md) | 13 | DESK-04, DESK-01, DESK-02 | Check real preferences and protect external resources | Automated and manual | Local checks only |
| [09-29-03](09-29-PLAN.md) | 13 | DESK-04, DESK-01, DESK-02 | Observe the actual hardened executable from outside the process | Automated | Local checks only |
| [09-31-01](09-31-PLAN.md) | 14 | DESK-04 | Order the final arm64 signing, tickets and distribution bytes | Automated | Local checks only |
| [09-31-02](09-31-PLAN.md) | 14 | DESK-04 | Refuse a substituted app before either rename | Automated and manual | Local checks only |
| [09-32-01](09-32-PLAN.md) | 14 | DESK-04 | Require signed metadata for protected Windows builds | Automated | Local checks only |
| [09-32-02](09-32-PLAN.md) | 14 | DESK-04 | Check publisher on the real updater selection path | Automated and manual | Local checks only |
| [09-33-01](09-33-PLAN.md) | 15 | DESK-04 | Verify independently signed Linux deliverables | Automated | Local checks only |
| [09-33-02](09-33-PLAN.md) | 15 | DESK-04 | Keep automatic updates confined to a writable AppImage | Automated and manual | Local checks only |
| [09-34-01](09-34-PLAN.md) | 16 | DESK-04, DESK-02, DESK-05 | Refuse an altered cached or differential update | Automated | Local checks only |
| [09-34-02](09-34-PLAN.md) | 16 | DESK-04, DESK-02, DESK-05 | Acquire and release the right hold across sleep and restart | Automated | Local checks only |
| [09-35-01](09-35-PLAN.md) | 17 | DESK-04, DESK-02, DESK-01, DESK-05 | Observe a genuine installed version transition | Automated | Local checks only |
| [09-35-02](09-35-PLAN.md) | 17 | DESK-04, DESK-02, DESK-01, DESK-05 | Prove recovery and separate the first publisher transition | Automated and manual | Local checks only |
| [09-36-01](09-36-PLAN.md) | 18 | DESK-04 | Gate the existing tag pipeline on verified deliverables | Automated | Local checks only |
| [09-36-02](09-36-PLAN.md) | 18 | DESK-04 | Require genuine signed upgrade outcomes per target | Automated and manual | Local checks only |
| [09-37-01](09-37-PLAN.md) | 19 | RUNTIME-05, RUNTIME-08, RUNTIME-10, DESK-01, DESK-02, DESK-04, DESK-05 | Reopen the same project without a second writer | Automated | Local checks only |
| [09-37-02](09-37-PLAN.md) | 19 | RUNTIME-05, RUNTIME-08, RUNTIME-10, DESK-01, DESK-02, DESK-04, DESK-05 | Reject incomplete evidence and document the receiving contracts | Automated and manual | Local checks only |
| [09-39-01](09-39-PLAN.md) | 20 | DESK-04 | Authorize one protected signature through the actual gate | Automated | [Local checks only](09-39-SUMMARY.md) |
| [09-39-02](09-39-PLAN.md) | 20 | DESK-04 | Move one immutable candidate from sealing to independent draft review | Automated | [Local checks only](09-39-SUMMARY.md) |
| [09-39-03](09-39-PLAN.md) | 20 | DESK-04 | Give installation, review and Work Zone distinct capabilities | Automated | [Local checks only](09-39-SUMMARY.md) |
| [09-40-01](09-40-PLAN.md) | 20 | RUNTIME-10 | Launch one contained writer against a live Windows lease | Automated and manual | Local pass, Windows qualification pending |
| [09-40-02](09-40-PLAN.md) | 20 | RUNTIME-10 | Retire the exact writer only after all descendants exit | Automated and manual | Local pass, Windows qualification pending |
| [09-40-03](09-40-PLAN.md) | 20 | RUNTIME-10 | Prove the Windows packaging change preserves the four service targets | Automated | Pending |
| [09-41-01](09-41-PLAN.md) | 21 | DESK-04 | Verify one sealed release against shared public policy | Automated | Pending |
| [09-41-02](09-41-PLAN.md) | 21 | DESK-04 | Bind native package producers to the protected signer | Automated | Pending |
| [09-41-03](09-41-PLAN.md) | 21 | DESK-04 | Verify an installed transition through a separate reader | Automated | Pending |
| [09-42-01](09-42-PLAN.md) | 21 | RUNTIME-10, RUNTIME-08, DESK-01, DESK-05 | Prove the selected helper before one real start | Automated | Pending |
| [09-42-02](09-42-PLAN.md) | 21 | RUNTIME-10, RUNTIME-08, DESK-01, DESK-05 | Expose the current writer capability only to authorized viewers | Automated | Pending |
| [09-42-03](09-42-PLAN.md) | 21 | RUNTIME-10, RUNTIME-08, DESK-01, DESK-05 | Enable only qualified Windows choices in the shared picker | Automated and manual | Pending |
| [09-43-01](09-43-PLAN.md) | 20 | DESK-02 | Require the issued service owner’s authenticated status evidence | Automated | Pending |
| [09-43-02](09-43-PLAN.md) | 20 | DESK-02 | Reconcile 09-20 with the single Phase 8 operator record | Automated and manual | Pending |
| [09-44-01](09-44-PLAN.md) | 22 | DESK-04, RUNTIME-10, DESK-01, DESK-02, DESK-05, RUNTIME-05, RUNTIME-08 | Bind independently approved public identities and provider implementations | Automated and manual | Pending |
| [09-44-02](09-44-PLAN.md) | 22 | DESK-04, RUNTIME-10, DESK-01, DESK-02, DESK-05, RUNTIME-05, RUNTIME-08 | Reconcile independently observed signed upgrades and installed continuity | Automated and manual | Pending |

## Checkout and replay

The 15 December 2026 UTC local run exercised authorized checkout use and recovery after losing an acknowledgment. Simultaneous launch and duplicate delivery use one execution owner. A legacy skill-cache fixture tried to launch three writers on a single directory. It now keeps one cache and three independent temporary Git checkouts. All 12 skill tests passed. The final eight-file unit run passed 450 checks and the five-file database recovery run passed 33. The separate desktop and CLI selection passed 563 checks. The seven-file source digest is `b43d798c01f49c4875e1d5e42613ccc00dc62e9237a9585a1070a3a6214626d7`.

Use `pnpm exec vitest run --project integration --maxWorkers=1 apps/api/src/checkout-trace.int.test.ts` with isolated services, then run the unit selection for `checkout.test.ts`, `daemon.test.ts`, `device-link.test.ts` and `session-skills.test.ts`. Tests using the local adapter do not qualify a vendor CLI. Cross-process ownership, OS packaging, recovery on restart and the acceptance matrix require separate checks.

## Linux updater control before 09-38

A local arm64 Bookworm image used the pinned Node 24.22.1 slim base and the frozen filtered
dependencies with lifecycle scripts disabled. The first fixture lacked the folder builder.
With that input restored, the unmodified slim base still failed the folder self-update test
because it had no compiler. Installing gcc, libc6-dev and linux-libc-dev in the disposable image
matched the API builder requirements. The offline maintenance run under UID 1000 then passed
270 tests including all four Linux updater controls. The single opt-in sentinel was skipped as expected.
This covered the existing folder helper and updater. Repeat with the final checkout helper and
the repository proof script for 09-38. Cross-platform packaging remains open.

## Checkout ownership and distribution

On 15 December 2026 two concurrent launches on a nested directory first reproduced a double writer. The checkout helper now acquires the physical directory before launch. Importing the device route from maintenance also exposed a startup cycle. Using the existing access service for the same device facts removed the cycle. The focused API and broader selections passed 62 and 394 checks respectively.

- **Kernel and daemon checks.** The same C source (`2f29b3cdfd25704f0886a2c8fd89cb1fffbaff7cccbca2c303b9b63a10b425d6`) passed six controls per target on APFS arm64 and Linux overlayfs on arm64 and emulated x64. The macOS x64 artifact was cross-built and inspected. The Linux arm64 offline run as UID 1000 passed 254 checks across the daemon, checkout, Device Link, signer and session skills. Its 865 input files have digest `b3218ecccfb395a184625715a3924c5a42a544af72fa6ef7f198d9034eb1fdcc`.
- **API image.** A pruned Linux arm64 image built from 6,834 files at digest `56f8c3298389adf7a52a229c59ea0b824e97c3bc64bd7d6fef4833f3d1f519aa` passed verification of all four host targets as a non-root user without networking. The 5,656,766-byte daemon has SHA-256 `a26abc87c439e272518bc1c35db57b4377dea657191a9584151a5f264696a42f`. This local build has no release commit.
- **Linux to macOS.** The distribution store and rendered installer verified the arm64 macOS companion. A second installation retained its inode. Both the previous and current update clients prepared, switched and reported the intended version. Every installation selected the expected helper with mode 0500. Both old versus new and new versus new contention trials returned one owner and one busy result. The test used disposable homes, loopback transport, a simulated npm install and synthetic adapters. Native x64 macOS execution, Windows and publisher verification remain separate.

## Desktop and adapter checks on 15 December 2026

The authorization and checkout selections covered queued permission changes, downgrade decisions,
checkout admission and resumption. The [checkout admission](09-05-PLAN.md) selection passed 186
database checks. The [branch checks](09-09-PLAN.md) passed 131. The [profile tests](09-07-PLAN.md)
passed 602 cases including recovery from an interrupted migration. The operating system key stores,
signed publisher transitions and vendor credentials still need platform review.

Two separate disposable macOS arm64 packages ran on the local host. The first rendered the sign-in
view offline. The second loaded the private origin, signed in through the real local API, opened the
authenticated WebSocket and signed out. The package source digest was
`94f1b2f74e5a050dd62e43502ee40a8631e7a769caa29581c2249a428ec85c5f`.
The origin and authentication cases passed in 3.2 and 13.3 seconds. The matching scoped selection
passed 720 cases. The [workspace decision](../../../docs/adr/0081-bundled-workspace-origin.md)
remains proposed. This ad hoc macOS test does not qualify the Windows or Linux packages, publisher
signing, the complete viewer boundary or production cutover.

## Wave 0 Requirements

- [ ] Capture the Phase 8 capability and identity contract, stale and current peer fixtures and exact CLI floors. Freeze the old behavior before changing contracts.
- [ ] Provide shared disposable Git fixtures, process barriers and descendant checks for aliases, collisions, failure cleanup and handoff.
- [ ] Add real local-control peers, storage backend doubles and deterministic clock, generation, suspend and resume injection.
- [ ] Build the packaged navigation and installation harnesses with independent OS accounts. Record all remote document attempts, negative publisher checks, controlled interrupted upgrades and protected migration outcomes.
- [ ] Reserve native platform and provider qualification with an authorized owner. Keep the signed release chain, true OS keyrings, kernel behavior and real sleep explicit.

## Standalone runtime, checkout lifetime and workspace on 15 December

The local macOS arm64 package used the combined inputs at
`2192d27f85c02dab27932ac9fb55928285f970f1d2d55da0fa97bc84a26827ac`.
The [package inspector](../../../apps/desktop/scripts/check-package.mjs) verified the standalone
runtime and its browser, SDK, adapter and native companions. The [update inspector](../../../apps/desktop/scripts/check-update-manifest.mjs)
checked the archive, file lengths, SHA-512 values and update source. Strict signature verification
passed on the extracted app. The two local update cases passed in 24 seconds, including the
corrupted download refusal. The feed used a synthetic release and installed nothing.

For [09-12](09-12-SUMMARY.md), each Linux build compiled the checkout component twice.
The pair matched byte for byte on each target. Six cases passed on the native arm64 VM and
six on emulated amd64 under OrbStack. Installed wake and native target qualification remain open.

For [09-23](09-23-SUMMARY.md), the second sign-in initially failed to establish a live connection
while the shell was loading. Three focused cases reproduced the scheduling problem. Reserving
admission for the connection and the identity check kept the total cap. The 31 transport checks
passed twice. The installed proof then passed local origin, sign-in and session switching in 3.7,
18.027 and 21.994 seconds on source
`f6d78c87e937480d20b8ddb77ca7062b4fce6942403427b18b16798e59c31918`.
The proof and ordinary package were built separately. Neither qualifies publisher signing,
notarization, release installation or a different operating system.


### 09-13 · Checkout and revision reporting

The four final local selections passed 276, 188, 477 and 156 checks respectively, with no skips. They covered the active checkout, bounded display fields, local path removal, the daemon, the protocol and the CLI. Four TypeScript projects and the scoped static checks passed. The temporary command inventory was restored and compared. The viewer and server checks in 09-14 remain open.


## Local service and update metadata

The [local service](09-17-SUMMARY.md) passed 984 checks twice. Local Linux arm64 and emulated Linux x64 produced matching pairs for each target. A different OS account, Windows and execution on real x64 hosts are still outstanding. The [update metadata](09-30-SUMMARY.md) selections passed 19, 56 and 705 checks. They use synthetic fixtures. Production signing and publisher trust still require the release owner's review.

The 09-14 prerequisites passed on the combined input with 08-19. Six negotiated and legacy database suites passed 50 checks, and the five daemon, link, checkout and Git suites passed 327.


### Working copy and desktop runtime checks on 15 December

- [09-14](09-14-SUMMARY.md) passed 62 database cases, 203 additional database cases,
  106 web checks and 585 runtime tests. This covers viewer changes and both revisions in a working copy.
- [09-18](09-18-SUMMARY.md) passed 1,066 tests across 51 files for local management and its dependencies.
- [09-19](09-19-SUMMARY.md) passed 72 focused tests and a wider run of 1,172 across 53 files
  for tool permissions and worker lifetime. These runs overlap. Their counts are separate.
- The combined source after 09-19 has 6,904 entries, SHA-256
  `1b2df80c902d38218bd7be8cedd46ea12c903d4703b1e3510bcbc671252c44f3`.
  Platform and release checks retain their own evidence requirements.

### Desktop navigation on 15 December

The [09-24 local record](09-24-SUMMARY.md) covers 1,250 unit and component checks and four journeys on a packaged macOS arm64 application. The bundle served local navigation, styles, fonts and worker assets. These results apply to the local build. The remaining platforms, viewer workflows and distribution checks are separate.

### Conflicting checkouts on 15 December

The [09-15 record](09-15-SUMMARY.md) covers 650 unit checks and two overlapping PostgreSQL selections of 73 and 152. A separate run against the exact merged 08-27, 09-15 and 09-19 sources passed 84 cases across 10 files in 193.49 seconds with no skips. An identical device capability report preserves the pending request. A changed report retires the previous leases. This run includes the original checkout trace, device negotiation, workspace calls and orderly shutdown. The combined 6,919-file source digest is `7622f8c9cd7c86ae3f530780a14700d69002e2b7ad84f179d8309b3ae1f161f1`. The browser choice belongs to 09-16.

### Local runtime status and management on 15 December

[09-20](09-20-SUMMARY.md) passed 95 CLI checks, 194 service checks, 408 daemon and
desktop checks, and 1,063 cases across 58 files in an overlapping regression run.
Only disposable providers and test service managers were exercised. Installed lifecycle,
platform storage and packaging remain separate qualifications.


### Installed workspace on 15 December

[09-25](09-25-SUMMARY.md) passed all six installed macOS arm64 cases on the same
local test package. They cover origin, authentication, session, navigation, the file
viewer and mini apps. All 770 unit and 119 web checks passed. The joined preview
suite requires the independent module initialization correction in 08-21.
Windows and Linux package checks remain outstanding.


### Pausing the desktop runtime on 15 December

[09-27](09-27-SUMMARY.md) passed 25 connection checks twice and 37 queue and wake
checks. The broader run passed 165 PostgreSQL and 834 unit checks. These exercises
use local peers. Desktop power integration and a physical wake still need validation.


### Desktop relaunch on 15 December

Both 09-21 selections passed (63 and 100 cases). The larger run passed all 771 cases.
The ordinary macOS ARM64 package passed the adoption test with a disposable local profile
and a mock keychain. It checked normal window close, quit, a surviving runtime after a shell
interruption, a deliberate stop and one restart after an idle runtime exit. The separate
adapter case completed its existing turn once. Package source digest
`f6136e4a72d235e4552b5d79ff016917e80bdbe303b33c4d576a6e2518628e6c`.
This was the 09-21 candidate. The integration retains the two viewer entries from 09-25
in the launcher. Other operating systems and real account checks remain outstanding.

### 09-16 checkout and delayed choice

The local fixture passed setup and both Playwright layouts on the integrated
candidate `edf3fed6a3463a29b12f3ae2aebf48ff4f11c8c9fc88d21bb8794eda82acfbb1`.
The first attempts exposed lost focus after cancellation and a disappearing
chooser during an accessibility check. Both cases now have query regressions.
A live update for the same pending session keeps the selection mounted and
disables actions until the current decision arrives. A change of authority
continues to retire the old selection. All 169 focused and 938 broader web
checks passed. The earlier tracer and delayed selection ran 141 and 107 checks
respectively. The unit batch passed 481 cases. The browser run includes the
two updated CLI fixtures and both follow-up web files. Its results do not
qualify a packaged operating system or production provider.

### 09-22 local folders on a managed desktop

All 131 desktop tests passed. Two focused tests cover a pending adapter
inventory during cold start. A fresh macOS arm64 package passed selection
and the full approved edit, offline narrowing and revocation journey in
97.699 seconds. The test used a synthetic account and mock keychain. Both
runs matched the same source before and after the tests. The 20-path
transfer includes the two query updates from 09-16. The combined graph is
`f16cba108e98b6bf870a3947b5a3cb99e31b5ad0ec4f722209293173c6bf4e85`.
Linux desktop proof and production keychain verification remain separate.

### 09-26 packaged workspace and API-only setup

The four isolated packaged checks for routes, account changes, session and
viewer passed on the current build. The separate mini app case and the
development smoke both passed. A locked macOS console could not provide a
key window for foreground menu and Quick Chat checks. Keep A1 and DESK-01
open for an awake, unlocked desktop and record the complete run separately.
The combined candidate is `4ad6d42349fab3eff6c5c3a2087e8b1e04bfdfe2f88f397eceb4fb07c57640fb`.

### 09-29 package inspection and window preferences

The second candidate passed 842 checks and the real development Electron
test for seven window roles. The macOS arm64 directory build passed offline
inspection after excluding unrelated build tools and confirming every required
runtime dependency. The first attempt detected four files changed by local signing.
Distribution signing, notarization and native installed observations stay open.
The combined candidate is `f60553d171bc8cbf1219b666bc827edcab7cc15e295040089072d0155d5c94e4`.

### 09-28 suspend and reconnection

The two development package checks passed on macOS arm64. The power case
injected suspend and wake in a disposable workspace. It took 46.925 seconds.
Both checks used the same pre-hardening package. The final focused rerun passed
44 unit checks and 10 real database checks. Real sleep, other hosts and a signed
installed package remain unobserved. The combined candidate is `1ab6050fb453e96bd1dd5dd18c204de8c3f2e3373b70d575f99539f1bc6befdf`.

### 09-31 and 09-32 desktop update checks

After merging the macOS and Windows packaging hooks, all 952 focused
checks passed in 51 files. Desktop typechecking and the three-file lint
check passed. The release tests used synthetic signing inputs. Distribution
signing, notarization and installation on supported machines remain open.
The combined candidate is `005f7904c188d579e1ac8e6609f5b715e3026a94210da7c96193825c9ddde229`.

### 09-33 Linux package selection

All 975 checks across 50 desktop and runtime test files passed on the local
candidate. The 18 focused tests passed twice. They exercise AppImage and
manual package behavior using synthetic signatures. Release assembly needs
the signatures beside both outputs. Actual package builds, publisher trust,
an installed update and the Linux service checks still require a supported
host. The merged source is `c18a290f1e4da67e99d3476ceed1fb5b26fe93bece4434dbb31680f96ebb8878`.

### 09-34 Automatic update preflight and recovery

Both 226-case checks and the 1,023-case desktop regression across 50 files
passed. The update owner and automatic policy must still match after an
idle wait. Manual updates retain their own review. Delivery remains limited
to full files. The current run used synthetic inputs. Installed transitions,
rollback, publisher verification and physical sleep and wake remain open on
the supported systems. The merged source is `0d272957c49a9690efe878beb20cb655473900c1cd01cc56205b3b7eb2ffbf81`.

### 09-35 Installed upgrade and recovery

The local regression passed all 1,051 tests in 52 files in 79.80 seconds
and all five synthetic Playwright checks. The controls distinguish a
signed upgrade from manual migration and require real observations on
both sides of a recovery. An installed update, a retry after each failure
and protected storage on a real target remain unqualified. No release
or installation ran. The combined candidate is `a4a09cd35a124358a1d2e417c383cdd5ea6f0a01d5d840565e663271d40d4cb2`.

### 09-36 Local release qualification

All 1,069 desktop checks in 53 files passed in 96.18 seconds. The
offline build, installed update and tag groups passed 78, 45 and 26
checks respectively. The release workflow now compares downloaded
assets with the authenticated inventory before promotion. Production
signers, immutable role settings and upgrades on supported hosts still
need independent verification. No publication, signing or remote CI
ran. The combined candidate is `0297d8fc07a853086b6d0a6d15d0411b455cd0f5a94164e629a3cca5dfaf53b0`.

### 09-37 Desktop continuity

Both runs of the checkout tracer passed 3 unit and 44 integration cases.
The desktop and CLI group passed all 1,082 cases. The development shell
used both recording adapters, kept one project owner across a restart
and applied the queued participant's withdrawal. The final run took
55.655 seconds. Inspection of the ordinary package did not launch it.
The combined source is `bfbd3a41fd4800f31305d72232ed8376c4eec468fc2345d2b664eedded6e2b2b`.

Seven other start cases failed on the earlier host consent fixture.
The revised Phase 10 candidate passed all 65 related cases. Withdrawal
of the running author while another operation waits needs a separate
receipt check. Physical wake, installed releases and provider accounts
remain unverified.

### Archive fixture completion

A combined run rejected one synthetic desktop archive. The fixtures had treated the packer's return type as a void promise. Two focused assertions observed that the destination stream was still finishing when the caller started reading or removing the source. All three fixture writes now await stream completion and confirm that the final bytes are available. The application reader and its validation rules are unchanged.

Both focused suites passed (19 archive checks and 41 release manifest checks). The two files passed formatting and desktop TypeScript. A further run with the workspace scratch-thread tests passed all 62 tests on the same two revised files. These are checks on locally generated archives. Signing and installation still require the corresponding platform qualification.


### 09-37 follow-up on 16 December 2026

The exploratory case in [the original continuity record](09-37-SUMMARY.md#deferred-verification) now has a regression for each adapter. Both reproduced the stalled queue. After reconnection the server can ask the device for the original prompt acknowledgement without sending an instruction. Both cases then passed, including loss of the running author's grant, removal of that author's waiting work and exactly one dispatch of the next eligible prompt. The supervised writer remains the original process. All eight real local checkout traces passed as part of the 63-case database run. This uses synthetic adapters and leaves physical and vendor qualification open. See [Phase 10](../10-worksession-core/10-VALIDATION.md#turn-recovery-after-reconnection) for the scope of the change.


### Continuity and ordinary macOS package inspection on 16 December 2026

The [shared queue exercise](../10-worksession-core/10-VALIDATION.md#desktop-queue-handoff-during-suspend-and-restart) and the ordinary package inspection used the same desktop source fingerprint `65c24b8a27f88f6511e8fc1a22b7a50abcf4ee6809c182bc7f245ca3fd18708a` and tool fingerprint. The private development profile completed one continuity scenario in 58.267 seconds. The two runs used different fixtures.

On macOS arm64, `node apps/desktop/scripts/packaged-workspace.mjs --ordinary --inspect-only` verified 389 local workspace resources, checked the ordinary entry point, renderer, build flags and daemon against the fresh package and returned zero. Archive SHA-256 was `c1116daa2630db5cc45df54de79a283e5360c026162fbc38601b91b9819bd3d5`. The CommonJS build emitted four warnings for `import.meta` in runtime sources. This offline inspection executed zero installed scenarios. Notarization, release signing, real sleep, OS stores and installed upgrades still require separate qualification.

### Ordinary desktop entry point

A second offline build with `NODE_ENV=production node scripts/build.mjs --out <fresh-directory>` from `apps/desktop` produced exactly the main script in the inspected archive, SHA-256 `f8b9f907c9f18a957ee599d35a2ffb3d4132b31a9e5225082dfc10e1b35b9500`. It reproduced all four compiler warnings. In these bytes the development checkout builder and the folder helper loader calls were absent. The only remaining `import_meta.url` use was inside a statically false development branch. This finding applies to that exact main process build. It does not qualify other platforms or an installed daemon.


### Desktop window focus and withdrawal on 16 December

On an awake Mac the first run retained the detached preview after withdrawal. Two web tests reproduced the missing refresh and the stale window title. The detached viewer now follows Saved file changes and shows the neutral title “File” on loss. All 51 checks across three web files passed. The following run passed window focus, Quick Chat and sign-in, then stopped because the old project fixture still requested device registration by code.

The ordinary macOS arm64 development package from 09-26, with the viewer and signed test pairing changes, passed all six Playwright scenarios together. They exercised the four windows, Quick Chat, account changes, project and session navigation, routes and viewers. The test checked the original file title before withdrawal, loss of both previews, the neutral title and secondary window closure at sign-out. Input SHA-256 `9aad8cb67f3f701a0fcaf79dbd41d91b90f8851ccd49984e83d1dfb4642518db`. Archive SHA-256 `7d67a615c0b5a2f4d75ede3be3ff557230c8de6be0643ea27b33d4a330ae4568`.

On the newer API, pairing alone still left the project request waiting for its host. The fixture now grants the named member device access and obtains the owner's authorization for the exact project, runtime, key generation and default mode. A separate integration run exercised the setup through the idle session with real PostgreSQL and Redis. API, web and desktop typechecks passed.

The six scenarios used the earlier development build with synthetic users. The later ordinary package rejects the inspection channel used by the test driver. Its release settings remain intact. The independent installed observer, physical menu input, production keychain, Windows and Linux remain separate qualifications.

## Manual-Only Verifications

Use independent disposable native profiles to qualify service adoption, authenticated IPC, OS credential stores, real suspend and resume, and installed update and recovery behavior. Record the platform, package digest, mode and evidence. Distinguish an unsigned development run from a signed upgrade. Mark any unsupported OS or authorized vendor scenario as open.

## Validation Sign-Off

- [ ] Check every task against its acceptance criteria and prerequisites. Verify no three consecutive tasks lack automated feedback.
- [ ] Execute all required tests and record the source identity, timings, expected skips and any unresolved platform checks.
- [ ] Confirm no private text, credentials, signed requests, absolute device paths or unreviewed browser diagnostics entered shared artifacts.
- [ ] Audit the evidence before setting `wave_0_complete` or `nyquist_compliant`.

Approval remains pending.
