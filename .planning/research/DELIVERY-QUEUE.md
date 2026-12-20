# Delivery queue for the agent waves and Work Zone

The original planning target of 16 December 2026 at 13:05 Bogotá time has passed. Record a pass only after the required check succeeds on the relevant sources. Keep blocked items open.

Start with [the repository instructions](../../AGENTS.md), [project state](../STATE.md), [requirements](../REQUIREMENTS.md) and [the roadmap](../ROADMAP.md). The [integration record](AGENTES-INTEGRATION.md) holds commands and results. [Wave 2](WAVE2-GROUPS.md) and [waves 3–5](WAVES3-5-GROUPS.md) define the separate agent checklist.

## Work in progress

As of 2026-12-18 at 00:33 UTC, 1,513 of 1,530 plans have a local summary. Formal acceptance stands at 846 plans.
There are 17 outstanding summaries across the following phases.

| Phase | Summaries due | Next evidence |
| --- | ---: | --- |
| 07.39 | 8 | Review the [124 flagged releases](AGENTES-INTEGRATION.md#mobile-dependency-recheck-on-16-december) before installing packages. Keep device and delivery checks separate from the responsive web flows. |
| 08 | 2 | Recheck [service management](../phases/08-device-trust-protocol-and-work-zone-permissions/08-31-PLAN.md) and the [installed runtime](../phases/08-device-trust-protocol-and-work-zone-permissions/08-32-PLAN.md). Record native Linux evidence separately. |
| 09 | 5 | Check the [Windows writer](../phases/09-desktop-shell-and-adapter-hardening/09-40-PLAN.md), native packaging, launch negotiation and the [independently reviewed installations](../phases/09-desktop-shell-and-adapter-hardening/09-44-PLAN.md). |
| 10 | 0 | The [session checks](../phases/10-worksession-core/10-27-SUMMARY.md) passed on a single build. Physical sleep and wake remain separate. |
| 11 | 2 | [11-21](../phases/11-work-zone-ui/11-21-PLAN.md) · Verify the macOS editor across packaging, dispatch and the supervised runtime. |
| 12 | 0 | See [both user journeys](../phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-VALIDATION.md#combined-local-checks-on-17-december). Verify the signed installation on two computers, a live provider and assistive technology separately. |

The [full local run on 17 December](../phases/10-worksession-core/10-27-SUMMARY.md) passed through 10-27 with 25,718 tests and nine skips. The [16 December attempt](AGENTES-INTEGRATION.md#combined-local-verification-on-16-december) records the two earlier failures.
The [Phase 12 rehearsal](../phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-VALIDATION.md#combined-local-checks-on-17-december) passed all 38 checks in 557.056 seconds on OrbStack, including backup and restore. The [subsequent local results](AGENTES-INTEGRATION.md#combined-local-checks-on-17-december) include the Agent checks, Electron archive recovery, 15 repository failures and their focused repeats. Verify the final tree locally.
Use the [phase validation maps](#execution-order) to check each dependency. A recorded summary can still have open platform checks.

## How to shorten the critical path

- Follow the [local verification rule](../../AGENTS.md#workflow) across every phase and the combined release. Run affected checks locally and continue independent work. Avoid duplicate runs. Keep external CI off unless explicitly requested, including after wave 5.
- Review independent modules, map outstanding requirements and prepare documentation while the machine runs integration checks. Record the owner and a handoff before editing shared paths.
- Run the smallest failing case first, then both sides of the changed contract and all affected regression groups. Group compatible specs under one build. Match the source digest, target, runtime and fixture profile before reusing it.
- Keep one browser contender per checkout. Use the shared machine lock and the existing compiler and PostgreSQL admission controls. Yield between groups. Separate fixtures that require fresh storage, origins, ports, credentials, synthetic providers or isolated ledgers.
- Count device pairings across both browser projects before grouping Work Zone tests. The [pairing route](../../apps/api/src/modules/device/pairing.ts) permits ten starts per client address in ten minutes. For 10-27 keep one verified build and run continuity, then history with host consent and rights, then presence with replay. Use a fresh isolated fixture per group and require every case on both viewports. Preserve any incomplete run separately.
- Check free disk and service health before large jobs. Pause new heavy work on pressure. Avoid duplicate installations, builds and concurrent compilers. Preserve volumes, active processes and receipts. Never prune shared storage to recover capacity.
- After a host restart, confirm the intended engine with `docker context show` and verify the project labels, ports and pinned image digests before starting services. On this host the active context is `orbstack`. Keep the shared scheduler, recovery inputs, source hashes and private evidence outside the checkout in an owner-only persistent directory. Keep temporary outputs separate per invocation. Rebuild lost receipts on matching sources. A summary alone cannot replace a missing proof.
- Preserve the first failure and exact assertion. Keep private diagnostics numeric, including setup and cleanup. Verify expected skips individually. A passing retry needs a recorded explanation.
- Record changed paths, tested revision, command, suite totals, intentional skips, unresolved risks and next action. Invalidate evidence affected by later changes. Never weaken access control, consent, quotas, isolation, timeouts or assertions to meet the target.

## Close the existing plan set

The agent checklist and the GSD plan count use different units. Keep the original 103 entries. Wave 1 accounts for 27, platform skills for eight and search for five. The table below tracks the remaining 63 entries. H9 has separate shadow and activation checks. Folding those two checks together would change the original count.

| Wave | Phase and checklist entries | Count |
| --- | --- | ---: |
| 2 | 07.29 — D1, D2, D3, D5, F4, F9 | 6 |
| 2 | 07.30 — C8, C9, C10, C14, B3, G2, G4, G5, K5, K6 | 10 |
| 3 | 07.31 — H1, H2, H3, H4, H5, H8, H9 (shadow), E4, B6 | 9 |
| 3 | 07.32 — E5, E6, E7, E8, E9, E10 | 6 |
| 3 | 07.33 — A7, A8, B1, B9 | 4 |
| 4 | 07.34 — G6, G10, G11 | 3 |
| 4 | 07.35 — G7, G8, G9, H10 | 4 |
| 4 | 07.36 — I4, I8 | 2 |
| 5 | 07.37 — J1, J2, J3, J4, J5, J6, B7 | 7 |
| 5 | 07.38 — H6, H9 (active), A13, C13, D7 | 5 |
| 5 | 07.39 — B5, B10, B14, I1, I2, I5, I7 | 7 |

Use the [plan history](../phases/) to locate each acceptance record. All 24 English walkthroughs for 07.28–07.39 have landscape and portrait exports. Only regenerate an affected scene if the demonstrated flow changes. Keep private evidence out of public tutorials.

The links below record the latest local results for each area. Reuse a result only for its recorded inputs. A shared dependency change can affect an unchanged spec. Before a commit, repeat the full local check on the exact integrated revision.

| Phase | Evidence to retain and next check |
| --- | --- |
| 07.28 | Keep the [82-case mixed Files and search result](AGENTES-INTEGRATION.md#files-and-search-in-one-workspace). Recheck affected results on changes to indexing, grants, viewers or the shared fixtures. |
| 07.29 | The [direct reaction check and 16 inherited specs](../phases/07.29-memory-that-grows-and-learns/07.29-VERIFICATION.md) passed. Repeat the consent and source checks if learning inputs or reactions change. |
| 07.30 | Retain the 268 reviewed images and [paired accessibility results](AGENTES-INTEGRATION.md#shared-files-settings-and-responsive-navigation). Recheck affected views and tool lists after Work Zone changes. |
| 07.31 | The [competing decisions and notice checks](AGENTES-INTEGRATION.md#approvals-notifications-and-legacy-clients) passed. Include both reviewers and the live list, badge and detail on a permissions change. |
| 07.32 | The [installed gateway](AGENTES-INTEGRATION.md#installed-gateway-on-orbstack) passed independent and cascading Stop. [Task continuation](AGENTES-INTEGRATION.md#background-tasks-after-the-work-zone-recovery-changes) passed 53 checks after 10-17. Recheck affected flows after transcript changes. Keep paid Pulse off until the provider ceiling is proven. |
| 07.33 | Retain [realtime removal and both viewports](AGENTES-INTEGRATION.md#agent-and-realtime-access-on-orbstack). Installed shortcuts, microphone permissions and a live steer remain [manual checks](../phases/07.33-chat-ergonomics/07.33-VERIFICATION.md). |
| 07.34 | The [offline image, broker, installed gateway and two UI runs](AGENTES-INTEGRATION.md#release-checks-still-open) passed. Keep local messaging synthetic. Live accounts remain unverified. |
| 07.35 | The [single-source run](../phases/07.35-keys-mcp-and-quorum/07.35-VERIFICATION.md) passed 194 cases and 16 setup and teardown cycles. Retain the measured phone viewport and competing-decision checks. |
| 07.36 | The [archive and interruption runs](AGENTES-INTEGRATION.md#packaged-folders-on-the-replacement-host) covered 44 images. Packaged Git and its four previews, Windows publication and live vendor qualification remain open. |
| 07.37 | The [integrated run](AGENTES-INTEGRATION.md#mini-apps-on-the-combined-build-on-15-december) passed all 53 profiles on one build. Keep the isolated 52-profile result separate. Screen reader, spreadsheet and deployment checks remain open. |
| 07.38 | The [18 sharing cases and 160 reviewed images](AGENTES-INTEGRATION.md#shared-access-and-export-on-orbstack) passed. Recheck viewer loss after permission and device changes. Keep operator observations separate. |
| 07.39 | Retain the [1,328 web observations and 34 focused cases](AGENTES-INTEGRATION.md#integrated-agent-and-meeting-replay-after-the-mini-app-inventory-update). Repeat affected views when navigation changes. The [integration recheck](AGENTES-INTEGRATION.md#mobile-dependency-recheck-on-16-december) lists 124 releases pending human review before [native execution](../phases/07.39-chat-meetings-usage-and-mobile/07.39-EXECUTION.md). |

## Requirements after 07.39

The tables track 39 requirements across phases 8–12. Use the linked validation records for the latest local results and the requirements register for formal acceptance. Some original gap descriptions in the register predate the device and session work. Reconcile them with tested behavior before changing acceptance.

### Execution order

The reviewed plans cover all 39 requirements in 162 plans and 395 tasks. The checks below map each task to its evidence. The planning checks covered dependency order, competing writers, scope, traceability and explicit failure conditions. The automated path probe did not recognize the command forms. Verify paths when running each command.

| Validation map | Plans | Tasks | Waves | First action and dependency |
| --- | ---: | ---: | ---: | --- |
| [08 · Device trust](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md) | 32 | 80 | 19 | Prove the protocol with a paired device. Review capability reporting and reconnect handling separately, then exercise both together. |
| [09 · Desktop and adapters](../phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md) | 44 | 103 | 22 | Once DEV-01 is verified, work on the shell and adapters alongside the remaining device controls. Keep physical platform checks separate. |
| [10 · WorkSession](../phases/10-worksession-core/10-VALIDATION.md) | 27 | 78 | 23 | Connect the verified device and adapter paths. Exercise ordering, reconnect, consent, stop and recovery before UI acceptance. |
| [11 · Work Zone UI](../phases/11-work-zone-ui/11-VALIDATION.md) | 22 | 59 | 11 | Test the session surfaces against the accepted service. Eleven plans touch 10–14 files. Keep each task to its declared scope and split a 14-file plan before expanding it. |
| [12 · Artifacts and acceptance](../phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-VALIDATION.md) | 37 | 75 | 16 | Verify the full transfer and review journeys locally. Record unavailable platform and signed release checks as outstanding. External CI remains disabled. |

Use a separate candidate for work on the next phase during a long verification run. Keep its original file hashes, reconcile each change once, and rerun affected gates after the merge. A development snapshot cannot replace the combined verification.

### Phase 8 · Device trust, protocol and permissions

Five device follow-up plans extend the original 27 plans. The first three have local evidence. The [validation map](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md) distinguishes the local checks from the remaining device and operator checks. Keep a single writer for schema changes and test the migration chain after every merge.

| ID | Existing evidence | Next acceptance check |
| --- | --- | --- |
| DEV-01 | [Protocol package](../../packages/protocol/src/index.ts), [frame ordering and replay](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#protocol-handoff). | Retest negotiation, adapter capabilities, unsupported events, reconnect and acknowledgments after Device Link changes. |
| DEV-02 | [Signed enrollment and rotation](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#device-identity-and-signing) and [legacy retirement](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#08-22-local-upgrade-and-compatibility-retirement) passed on disposable installs. | Qualify enrollment, restart, locked storage, revocation and recovery on each supported host. The Linux service [stopped at the storage check](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#08-25-desktop-restart-and-linux-installation). |
| DEV-03 | [Device settings](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#devices-permissions-and-session-recovery) and [40 browser cases](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#08-26-combined-browser-repeat) covered ownership, removal and adjacent journeys. | Recheck both viewers after device projections or event handlers change. Confirm installed clients lose the revoked connection. |
| DEV-06 | The [permission matrix](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#combined-device-and-checkout-checks) exercised four templates across 15 actions. | Keep all 60 combinations when adding queue, file and launch actions. Retest earlier restrictions and live changes. |

### Phase 9 · Desktop and runtime adapters

| ID | Existing evidence | Next acceptance check |
| --- | --- | --- |
| RUNTIME-05 | The [adapter qualification record](../../docs/workzone/adapter-qualification.md) distinguishes offline mode and downgrade checks from live vendor behavior. | Qualify each supported runtime against its installed version, device policy, effective access and restrictions on outside content. |
| RUNTIME-08 | [Checkout and revision reporting](../phases/09-desktop-shell-and-adapter-hardening/09-13-SUMMARY.md) covers the local checkout and Git state. | Verify that the pinned base stays fixed across later turns and that a permitted diff is bounded and repo-relative in [10-17](../phases/10-worksession-core/10-17-PLAN.md). |
| RUNTIME-10 | [Concurrent starts](../phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md#checkout-ownership-and-distribution) reproduced a second writer. The corrected helper passed local macOS and Linux checks. | Recheck delayed folder choice after any admission change. Keep Windows and real provider qualification open. |
| DESK-01 | [Six development package checks](../phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md#desktop-window-focus-and-withdrawal-on-16-december) passed on an awake Mac, including Quick Chat, focus and removal of the detached preview and title. | Check physical menu selection and the independent observer on the installed release. Verify [API-only setup](../phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md#09-26-packaged-workspace-and-api-only-setup) on Windows and Linux. |
| DESK-02 | The [local control service](../phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md#local-service-and-update-metadata) and [desktop restart](../phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md#08-25-desktop-restart-and-linux-installation) have separate results. | Exercise independent OS accounts, platform storage, Windows transport and service recovery on supported installations. |
| DESK-04 | The [local release checks](../phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md#09-36-local-release-qualification) covered package inspection, update fixtures and inventory. | Keep publisher signing, notarization, real upgrades, rollback, storage and per-platform installation open until observed. |
| DESK-05 | The [continuity run](../phases/10-worksession-core/10-VALIDATION.md#desktop-queue-handoff-during-suspend-and-restart) exercised pending and active work. The [ordinary package inspection](../phases/09-desktop-shell-and-adapter-hardening/09-VALIDATION.md#continuity-and-ordinary-macos-package-inspection-on-16-december-2026) used the same desktop source. | Test physical sleep and wake on a supported installed build. Check the original turn, queued work, one reattachment and a single supervisor. |

### Phase 10 · WorkSession core

Keep the existing authenticated prompt and single-dispatch guarantees as regression controls. WZ-02 and WZ-07 are already checked in the requirements register and are outside these 14 rows.

| ID | Existing evidence | Next acceptance check |
| --- | --- | --- |
| WZ-01 | [Serialized execution](../phases/10-worksession-core/10-VALIDATION.md#10-01-serialized-execution-and-recovery) passed across two replicas. [Desktop recovery](../phases/10-worksession-core/10-VALIDATION.md#10-16--work-zone-after-a-host-sleeps) preserved the pending decision and queue in two fresh Electron runs. | Qualify physical sleep and the installed build. Repeat admission and recovery after the remaining session changes converge. |
| WZ-03 | [Participant changes](../phases/10-worksession-core/10-VALIDATION.md#participant-changes-while-a-prompt-is-pending) and [session visibility](../phases/10-worksession-core/10-VALIDATION.md#session-visibility-ownership-and-navigation-after-queue-ordering) have integrated coverage. | Exercise each new action against its exact permission. Keep pending requests and stale replies in the checks. |
| WZ-04 | [Desktop origin](../phases/10-worksession-core/10-VALIDATION.md#10-10-desktop-prompt-origin) and [durable prompt identity](../phases/10-worksession-core/10-11-SUMMARY.md) include retry and attribution checks. | [Operation replay](../phases/10-worksession-core/10-VALIDATION.md#combined-regression-follow-up) preserves attachments and rejects missing IDs before effects. Compare the actor, mode, device and timestamps in both clients and the audit record. |
| WZ-05 | [Shared queue actions](../phases/10-worksession-core/10-VALIDATION.md#shared-queue-actions-and-late-updates) now require an operation ID and current revisions. Both layouts preserved the waiting prompt across reload. | Repeat the two-controller workflow on the combined build, including a concurrent edit and a lost acknowledgement. |
| WZ-06 | [Steering](../../apps/api/src/modules/work-session/steer.int.test.ts) and [stopping after a model change](../phases/10-worksession-core/10-VALIDATION.md#active-turn-after-a-model-change) retain the original attempt and payer. | [Desktop and phone](../phases/10-worksession-core/10-14-SUMMARY.md) passed both steering paths with a simulated runtime. Check the adapter-specific controls and the fallback when steering becomes unavailable. |
| WZ-08 | [Approval checks](../phases/10-worksession-core/10-15-SUMMARY.md) cover expiry, reconnect and withdrawal. The [queued-turn replay](../phases/10-worksession-core/10-VALIDATION.md#10-15--approval-detail-after-a-queued-turn) passed twice on desktop and phone. | Repeat simultaneous decisions, viewer-only access and lost acknowledgments with the final lifecycle and device changes. |
| WZ-09 | [Session service](../../apps/api/src/modules/work-session/service.ts) publishes live deltas. [Batching tests](../../apps/api/src/modules/work-session/delivery-batching.int.test.ts) cover delivery. | Compare durable checkpoints with cursor replay. Verify bounded deltas, transient tool output and no duplicate transcript after reconnect. |
| WZ-10 | [Working tree checks](../phases/10-worksession-core/10-17-SUMMARY.md) covered path and size limits. [Desktop and phone](../phases/10-worksession-core/10-VALIDATION.md#10-17--reviewing-changes-during-a-live-session) cleared an open diff after withdrawal and fetched it again after a new grant. | Repeat withdrawal during transcript replay and check the combined session history for stale Git details. |
| WZ-11 | [Session view](../../apps/web/components/work-zone/session-view.tsx) already uses presence data. | Distinguish controlling, viewing diff, typing, following and away, including expiry, disconnect and access loss. |
| WZ-12 | [Session visibility](../../apps/api/src/modules/work-session/visibility.ts) and [notices](../../apps/api/src/modules/work-session/approval-notices.ts) provide the audience boundaries. | Verify follow and unfollow without gaining control. Stop future notifications after access loss and test preferences. |
| WZ-13 | [Desktop recovery](../phases/10-worksession-core/10-VALIDATION.md#10-16--work-zone-after-a-host-sleeps) retained the offline time across reload, restored a pending approval and refused work from a departed member with both recording adapters. | Check physical sleep, restart and wake on a qualified installed desktop. Repeat with interrupted assistant text after the checkpoint changes. |
| WZ-14 | [Host consent](../phases/10-worksession-core/10-VALIDATION.md#10-05-visible-owner-consent) passed on desktop and phone after an explicit decision in another tab. | Recheck admission, expiration and withdrawal before dispatch or resume. Keep installed device checks separate. |
| WZ-15 | [Rename](../../apps/api/src/modules/work-session/rename.ts) and [settle](../../apps/api/src/modules/work-session/settle.ts) are separate controls. | Prove configurable archive of eligible completed sessions without archiving active or reopened work. |
| WZ-16 | [Event stream](../../apps/web/components/work-zone/event-stream.tsx) renders a transcript. [Search projection](../../apps/api/src/modules/search/documents.ts) has source-specific exclusions. | Confirm the approved scope for session history search. Test permitted matches, hidden sessions, stale results and revocation before expanding the index. |

### Phase 11 · User interface and notifications

| ID | Existing evidence | Next acceptance check |
| --- | --- | --- |
| DESK-06 | [Desktop notifications](../../apps/desktop/src/main/index.ts) and [web notifier](../../apps/web/components/notifications/os-notifier.tsx) cover distinct paths. | Check completion, failure, approval, mention and offline events, deduplication, privacy and correct deep links with multiple windows. |
| DESK-07 | [Desktop IPC tests](../../apps/desktop/src/shared/ipc.test.ts) constrain renderer capabilities. | Test editor opening for VS Code and Cursor only on the executing host. Resolve only authorized session-relative files and reject other windows and path escapes. |
| WZUI-03 | [Timeline](../../apps/web/components/work-zone/timeline-rows.tsx) and [turn summaries](../../apps/web/components/work-zone/turn-summary.tsx) group tool activity. | Verify Normal, Verbose and Summary modes against the same protocol replay and keyboard controls. |
| WZUI-05 | [Queued bubbles](../../apps/web/components/work-zone/queued-bubbles.tsx) and [queue panel](../../apps/web/components/work-zone/queue-panel.tsx) show authors and actions. | Check priority, run next, drag and keyboard reorder, conflicts, disabled actions and focus after removal. |
| WZUI-06 | [Changes panel](../../apps/web/components/work-zone/changes-panel.tsx) and [session view](../../apps/web/components/work-zone/session-view.tsx) host related controls. | Test unified and side-by-side diffs, read-only terminal output, Activity, Files, Context and People. Ensure hidden content clears on revocation. |
| WZUI-07 | [Session view](../../apps/web/components/work-zone/session-view.tsx) and [footer](../../apps/web/components/work-zone/session-footer.tsx) show session context. | Verify host, runtime, model, branch, live presence, Share and Queue on all target layouts and at high text size. |
| WZUI-08 | [Composer](../../apps/web/components/work-zone/composer.tsx) and [prompt file tests](../../apps/api/src/modules/work-session/prompt-files.int.test.ts) cover attachments. | Preserve image delivery. Check authorized host autocomplete, relative-path file mentions, host loss, stale paths and denied files. |
| WZUI-09 | [Usage receipts](../../apps/api/src/modules/work-session/usage-receipts.int.test.ts) and [model controls](../../apps/web/components/work-zone/reasoning-menu.tsx) provide inputs. | Check session tokens, context window and cost against real receipts. Distinguish unavailable prices from zero and avoid charging duplicate turns. |

### Phase 12 · Artifacts and end-to-end acceptance

| ID | Existing evidence | Next acceptance check |
| --- | --- | --- |
| ART-01 | [Storage tests](../../apps/api/src/modules/artifact/storage.int.test.ts) and [session file transfer](../../apps/api/src/modules/work-session/file-transfer-routes.ts) cover part of the path. | Trace one host artifact from containment and policy through hash, scanning, encrypted upload and publication. Refuse invalid bytes and stale grants. |
| ART-02 | [Attachment tests](../../apps/api/src/modules/artifact/attachments.int.test.ts) cover current access. | Test independent preview and download rights, audit, short expiry and loss of access after revocation, including a URL already issued. |
| ART-03 | [Storage](../../apps/api/src/modules/artifact/storage.ts) and [sweeper](../../apps/api/src/modules/artifact/sweeper.ts) provide storage operations. | Verify enabled, encrypted-only and disabled modes, retention, restart and cleanup isolation across organizations. |
| ART-04 | [Proposals](../../apps/api/src/modules/work-session/proposals.ts) and [bot cards](../../apps/api/src/modules/work-session/bot-card.ts) provide reviewed entry points. | Launch from channel, thread and AI chat with a selected project and available host. Verify the originating live card, Open, Follow and subsequent access loss. |
| ART-05 | [Session creation](../../apps/api/src/modules/work-session/start.ts) and [visibility tests](../../apps/api/src/modules/work-session/visibility.int.test.ts) provide destination checks. | Exercise consented AI chat handoff of the summary, authorized participants and intersected permissions. Refuse stale membership and preserve private context boundaries. |
| ART-06 | [Work Zone journey](../../e2e/tests/work-zone.spec.ts) covers a local integrated flow. | Map PRD scenarios A and B to one compose rehearsal with the approved web substitution for A. Preserve local evidence separately from signed desktop and final release verification. |

## Closing the queue

Update this file when a remaining action changes. Record live evidence in the phase validation and verification files, keep historical failures visible and reconcile the GSD plan count separately from the 103-item agent checklist. Do not mark a platform pass based on a source check, a simulator estimate or a browser screenshot.
