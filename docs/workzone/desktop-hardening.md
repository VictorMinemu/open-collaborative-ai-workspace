# Desktop continuity and release evidence

A developer should be able to reopen the same authorized session after a network interruption or sleep. A
successful return requires the original execution owner, the original admitted checkout and a fresh
authorization decision for the next action. Keep a stopped, missing or revoked owner separate from an
offline one.

## What has been observed

The [API trace](../../apps/api/src/checkout-trace.int.test.ts) uses real disposable PostgreSQL, Redis, Git
repositories and a signed device. It drives two recording adapters, authenticated local management, a
duplicate suspend and wake, an interrupted receipt, an aliased directory and competing checkout choices.
The [development desktop scenario](../../apps/desktop/e2e/desktop-continuity.e2e.ts) starts with the
bundled project picker and an independent recording peer. Both adapters completed the original and
authorized follow-up prompts once each. The withdrawn author's queued request failed before execution. A
separate approval survived, the admitted base stayed fixed through a later commit and device removal
retired command outcomes. The desktop process changed on relaunch. The peer's owner stayed the same.

The macOS arm64 development check used a private profile, a synthetic signer, a mock keychain and an
injected network interruption. The API trace also injected the power events. Actual sleep, an installed
signed application and provider behavior each need independent evidence. An offline inspection of the
ordinary package checks its contents without exercising a running installation.

| Requirement | Evidence available to the next team | Still required |
| --- | --- | --- |
| RUNTIME-05 | The recording adapters received Plan only. The adapter suites cover dispatch ceilings, consent, agent limits, taint and settings changes. | Review the [exact provider combinations](adapter-qualification.md), Linux preflight, native Auto, Full access, downgrade, local opt-out and reviewer restoration. |
| RUNTIME-08 | The original commit survived a later HEAD, a linked copy and reconnection. The diff suite checks authorization, Git metadata, dirty files and reply projection. | Exercise each target filesystem and the installed viewer. Keep the independent diff permission and richer comparisons in the receiving scope. |
| RUNTIME-10 | The physical alias could not launch a second writer. One of two concurrent copy choices succeeded. The [native lease](../adr/0080-physical-checkout-ownership.md) tests cover separate processes and first mutation. | Verify volume identity, aliases, overlapping directories, descendant exit and orphan recovery on each host. Windows must refuse writer activation until supervised writer containment is available. Verify the four service targets independently. |
| DESK-01 | The bundled renderer opened a project, chose a separate copy and reopened the same session. Earlier ordinary macOS exercises covered routes, account changes, session, viewers and mini apps. | On each signed target check all windows and routes, remote document refusal, origin and CSRF, realtime isolation, offline recovery and native focus. The locked macOS console left foreground menu and Quick Chat focus open. |
| DESK-02 | The supervisor adopted the original owner. Earlier isolated runs covered explicit Stop, folder recovery and status. | Establish protected installation generations, authenticated Unix sockets or named pipes, restart without system Node, endpoint ownership, terminal stop and process survival under actual system controls. |
| DESK-04 | Local checks cover the release comparison, updater eligibility, rollback model, archive inventory and fuses. | Strong storage and locked-store recovery, initial publisher transition, stable signed feed, notarization where required, the published signed upgrade, six recovery journeys and independent release review remain open on every target. |
| DESK-05 | The API observed `host_offline`, one reattached writer, ordered receipts, a pending approval, successful authorized work and revocation. | Run short and extended physical sleep, network change, actual owner death and revocation on each installed target. Observe the transition from a second authorized client. |

[ADR-0005](../adr/0005-local-runtime-daemon-process-model.md) specified a standalone daemon. Its original
ad hoc Apple silicon demonstration covered startup, tray, status and restart. Quitting the original shell
stopped the daemon. That demonstration cannot establish survival after Quit, another platform or publisher
trust. Accepted [ordered shutdown](../adr/0076-device-link-ordered-shutdown.md),
[protocol](../adr/0077-device-protocol.md), [signed enrollment](../adr/0078-device-identity.md),
[permissions](../adr/0079-work-zone-permission-templates.md) and
[physical ownership](../adr/0080-physical-checkout-ownership.md) govern this handoff. The
[bundled origin](../adr/0081-bundled-workspace-origin.md),
[standalone interpreter](../adr/0082-standalone-desktop-runtime.md),
[control lifecycle](../adr/0083-local-control-lifecycle.md) and
[release trust](../adr/0084-desktop-release-trust.md) proposals remain open. Preserve the prior
[updater deviation](../adr/0046-desktop-app-self-update.md) until qualification.

## Receiving contracts for Phase 10

1. **Admit the device.** Follow the [installation sequence](../INSTALL.md) and
   [device recovery guide](../SERVER.md#device-upgrades-and-recovery). A current registration proves
   possession against the configured API and the exact owner, organization, device and generation.
   Upgrading or replacing a key requires approval. Older frame shapes confer no authentication. The
   signed-only release rejects the old token. A lost response can recover a committed binding with the
   current key. Never infer revocation from an unavailable local store.
2. **Bind the project.** The API owns sessions, prompts, audit and history. Use stable project, session and
   device IDs. Keep the project path and its physical identity on the device. The desktop's
   registered-project start carries the current viewer. A pending admission returns a draft. Its reserved
   session ID cannot open an active session. Handle a conflict only for its current attempt and the choices
   the server returned. Commit one explicit choice. Retry rechecks availability. Copy requires a distinct
   root, lease and branch. Cancellation never releases the first writer.
3. **Preserve the base.** Check the negotiated `checkout: 1` capability and admitted owner before observing
   or mutating the checkout. The admitted `baseState` is `commit`, `unborn` or `non_git`. Only `commit` has
   a `baseSha`. Legacy history stays `unknown`. Never reconstruct the base from a later `headSha`. Request
   the current branch, dirty state, file list and bounded patch on demand. Only the authorized viewer
   receives the projected reply. Keep paths repository-relative.
4. **Recheck permission.** Apply the strictest live user, project, agent, organization and device cap at
   dispatch and after asynchronous work. Intersect reported adapter capabilities, supported modes, sharing,
   sponsorship, taint and local restrictions.
   [ADR-0012](../adr/0012-full-access-mode-and-shared-devices.md) requires the organization policy, device
   owner opt-in, requester permission and sharing ceiling for Full access. A prompt, steer or restored
   setting cannot grant it. Recheck current session visibility at diff request and delivery. Assigned
   templates and explicit diff denials apply now. Existing unassigned sessions retain read compatibility
   when only the separate permission is missing. Universal independent `DIFF_VIEW` enforcement remains
   pending.
5. **Pause and reconcile.** Negotiate `park: 1` and `resume: 1` on the authenticated link. A short park
   preserves the writer. Disconnect or power loss alone cannot fail a turn. Reconcile the current
   inventory, outstanding approval and committed per-session `localSeq` before dispatch. Omitted inventory
   makes no claim. An empty inventory reports no live sessions. An unstarted checkout may have a zero
   cursor without appearing in the live set. Event receipts follow durable commit. A command
   acknowledgement only records that command's outcome. Replaying a lost receipt cannot launch the
   operation again. Ordered shutdown has its own negotiation. Reject a replaced connection and stop
   delivery after loss of authority.
6. **Keep local control private.** The desktop hands protected launch material to the supervisor through
   the inherited pipe. Keep management generations, device signatures, folder recovery and session-tool
   grants separate. Adopt only the authenticated matching instance. Uncertain ownership blocks replacement.
   Explicit Stop and confirmed owner death have separate handling. Phase 11 owns editor and notification
   work. The present viewer and synthetic wake exercise grant neither editing nor notification permission.

### Service handoff

The service distribution carries independently selected checkout and control helpers for Linux and macOS on
arm64 and x64. The API builder's host cannot choose the service executable. Preserve the separate folder
companion, pinned inputs, bundle and lockfile checks. Recheck initial installation, idle self-update,
recovery and legacy rejection against each actual target. The earlier Linux installer selected the correct
companion and returned 78 when protected storage was unavailable. Enrollment and subsequent service
operation on that host remain unqualified. Compilation or emulation alone cannot close a native row.

## Review an evidence set

Use the [fixed inventory and comparator](../../apps/desktop/scripts/desktop-evidence.mjs). Generate the
inventory locally with `node apps/desktop/scripts/desktop-evidence.mjs --inventory`. Each of its 190 rows
fixes the requirement, check, evidence class, target and whether the expected behavior is a refusal. A
successful negative check must observe the refusal. A failed or skipped test never supplies it.

Call `reviewDesktopEvidence(review, observations)` with a separately reviewed selection and the
observations to compare. It returns a redacted report. The selection is independent of the submitted
results.

- `review.inputs` contains the exact source revision and SHA-256 digests for the source graph, fixtures,
  toolchain and policy. An isolated snapshot can use its full digest as its revision. Protected
  installation verification requires the reviewed commit.
- Each entry in `review.targets` binds one class and target to a reviewed authorization digest and a binary
  inventory. Cover provider versions, account eligibility, approving authority, OS, filesystems, release
  inputs and key policy in the applicable reviewed records. Use separate reviews for different
  authorization scopes. Never supply credentials or account details.
- Each observation repeats the selected inputs, class, target, authorization and binaries. Add the exact
  check name, a unique SHA-256 reference to the private observation and ordered `attempts`. Each attempt
  has `result`, `durationMs` and a bounded reason, with `null` for success. Record the first failed
  attempt, retries and skips even if the final attempt succeeds.
- Missing or unreviewed rows, changed sources or binaries, skips, retries and failures leave the affected
  requirement open. Unknown fields, duplicate evidence, mismatched classes and malformed values are
  refused. Re-run on the changed inputs. Preserve the old private results. A complete match means ready for
  independent review. The comparison cannot issue a release approval.

| Class | Pin to the reviewed observation |
| --- | --- |
| Synthetic or disposable integration | Portable source case, measured host platform and runner digest. Keep the actual database and browser work separate from model simulations. |
| Instrumented development | Development executable and staged build. Include the compiled main entry, preloads, renderer and daemon. |
| Packaged service | Service daemon, lockfile and the target checkout and control companions. |
| Packaged desktop, signed installation, physical wake, authorized provider or protected release | Each class needs its own authorization and matching executable, archive, daemon, checkout and control digests for macOS arm64, Windows x64 or Linux x64. |
| Installed transition | In addition to the successor, pin the reviewed predecessor, its archive and executable, and the feed. A changed version label alone is insufficient. Verify the upgrade and all recovery paths through the separate protected release gate. |

### Reproduce the local checks

Use the reviewed Node and pnpm versions, an isolated test profile, pinned Git, verified runtime inputs,
disposable test containers and the shared machine lock. Use the development path only on an isolated macOS
test account with mock storage or a supported disposable Linux desktop. The launcher creates a private
build and refuses other scenarios in development mode. Never attach test instrumentation to a hardened
archive.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/desktop-continuity.test.ts apps/desktop/src/main/workspace-package.test.ts apps/desktop/src/main/workspace-transport.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/checkout-trace.int.test.ts apps/api/src/modules/work-session/power-resume.int.test.ts apps/api/src/modules/work-session/checkout-conflict.int.test.ts apps/api/src/modules/work-session/checkout-diff.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/desktop-evidence.test.ts apps/desktop/src/main/installed-upgrade.test.ts apps/desktop/src/main/release-gate.test.ts
node apps/desktop/scripts/packaged-workspace.mjs --development desktop-continuity.e2e.ts
node apps/desktop/scripts/packaged-workspace.mjs --ordinary --inspect-only
```

Use the separate approved web profile for `work-zone-checkout.spec.ts`. Run the combined checks on the
exact joined revision before assigning evidence. Preserve the received authorization requirements in
neighboring tests, including positive host consent where a cross-owner start must succeed.

### Protected observation

Only the protected runner can exercise `observeDesktopContinuity`. It calls the
[native observer](../../apps/desktop/scripts/native-observer.mjs) outside the unmodified installation. The
observer checks the signed release, native publisher, measured archive, resources, executable and fuses
before and after the journey. Use operating-system launch and approved accessibility controls. Compare the
independent API timeline to the same challenge, episode, owner, device, approval, base and cursor. Reject
injected hooks, inspector attachment, Node option injection and RunAsNode.

The local CLI has no native driver. Keep the private provider, published upgrade, independent rollback and
signing checks in the [protected release procedure](desktop-release-qualification.md). Without the approved
inputs and actual hardware observations, those rows remain open. Share only the bounded result, approved
digests and references. Keep raw observations private.
