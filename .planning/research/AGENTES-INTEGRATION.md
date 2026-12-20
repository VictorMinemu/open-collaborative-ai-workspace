# Local integration of the personal agent waves

This log follows [wave 2](WAVE2-GROUPS.md) and [waves 3–5](WAVES3-5-GROUPS.md). Each phase has its own validation plan.
The checks below cover changes that cross the phase boundaries. They use synthetic accounts and local services.

## Scope on 2026-12-15

[Search and web research](../phases/07.28-unified-search-web-research/07.28-VERIFICATION.md) passed its repository
check before commit `4cd8c086e`. The combined 07.29–07.39 verification passed at 02:34 UTC.
After eight changes to the connector view, its tests and other fixtures, the repeat passed at 17:48 UTC.
The two later mini app inventory changes passed focused checks and both protected replays.
The next full check must include those changes and the subsequent device, desktop and Work Zone work.
Native mobile qualification remains open.

The local inventory compares SHA-256 digests of test files with their latest passing runs. A changed file needs
another run. A matching digest identifies the test definition only. Different batches ran against successive
revisions of the implementation. Earlier runs requested a single worker on the command line, but some inherited a two-worker environment setting.
The final repository run sets `VITEST_MAX_WORKERS=1` explicitly and exercises all projects together.

| Check | Observation |
| --- | --- |
| Unit and web | 1,249 matching files and 15,340 passing tests across batches. Nine conditional cases were skipped in the Codex replay and Linux daemon suites. |
| PostgreSQL and Redis | 1,026 matching integration test files. The reruns include previously failing files and the combined cross-tenant inventory. |
| TypeScript | All 13 workspace and browser check tasks passed with cache reads disabled. Database and API checks passed after serializing directory reads. Web and E2E checks passed after correcting the reaction race. |
| Repository scripts | 379 Node tests plus both tracked-file checks passed. The latter used a temporary Git index with the reviewed implementation files. |
| Formatting and static checks | Biome checked 6,131 files with zero errors, 31 warnings and informational findings. Semgrep, license, field and ownership checks passed on the 3,326-file implementation set in a separate Git index. |

Of the 31 Biome warnings, 28 concern generated schema snapshots larger than 1 MiB. The remaining three concern
unchanged Local Runtime source. The database check read all 98 snapshots and their SQL files, checked that each
parent appears earlier and that there is one final revision, and compared the files with the inputs in an isolated
copy. Drizzle found no schema changes there.

The planning check matched all 563 plans in 07.28–07.39 to roadmap entries and mapped all 90 requirement
identifiers to the traceability table. It compared recorded dependencies with the execution order. In 07.33 the six
functional stages span 22 execution waves. Summary counts include interim reports, so they cannot establish acceptance.

## Checks spanning more than one phase

| Behavior | Local evidence |
| --- | --- |
| A current private reaction may guide a proposed change. Removing it invalidates that proposal. | [Reaction evidence](../../apps/api/src/modules/memory-growth/memory-growth-reactions.int.test.ts) and [the scheduler](../../apps/api/src/modules/memory-growth/memory-growth-reaction-join.int.test.ts) ran against the integrated reader with `OCW_REQUIRE_REACTION_JOIN=1`. |
| Quoted replies and shared file references must stay out of learning input. | [Direct messages](../../apps/api/src/modules/memory-growth/quoted-reply.int.test.ts), [channel style](../../apps/api/src/modules/memory-growth/quoted-style.int.test.ts) and [shared pointers](../../apps/api/src/modules/chat/shared-learning-origin.int.test.ts) exercise the persisted input and its use. |
| A removed private channel must lose its name even when the drawer is closed or the first page is pending. | [Membership](../../apps/web/lib/channel-membership.test.ts) and [late responses](../../apps/web/lib/chat-access-loss.test.ts) cover draft labels, board snapshots, older column pages, saved messages and threads. The [subscription check](../../apps/web/lib/channel-access-check.test.ts) covers loss of access between the initial page and the live subscription. Both widths of the [responsive journey](../../e2e/tests/realtime-access.spec.ts) exercise that handoff, removal from an open channel and voluntary leave. |
| A bot queue refresh cannot erase a new reaction or restore one that was removed. | [Three delayed read regressions](../../apps/web/lib/chat-reaction-order.test.ts) failed before the fix and passed with the corrected queue, detached window and thread behavior. |
| A silent turn must preserve the user's Run next choice across reload. | The joined [steering journey](../../e2e/tests/0733-bot-steer.spec.ts) passed at both widths. All 17 phase cases passed, including setup. |
| An action needs all mandatory decisions before its effect can run. | [Concurrent votes](../../apps/api/src/modules/approval/quorum-race.int.test.ts), [one-use claims](../../apps/api/src/modules/agent-channel/governed-claim.int.test.ts) and [mandate edits](../../apps/api/src/modules/agent/delg-mandate-edit.int.test.ts) cover the independent obligations. |
| A reviewer must be able to distinguish names without acquiring directory access. | [Display labels](../../packages/contracts/src/review-choice-labels.test.ts) cover repeated names, equivalent Unicode spellings and names that already contain a generated suffix. The [configuration review](../../apps/api/src/modules/agent/delg-mandate-configure.int.test.ts) verifies that reassignment invalidates the old revision. |
| A deployment must preserve each hold on a reviewed action. | [Reapplying the policies](../../packages/db/src/delg-upgrade.int.test.ts) retains the earlier denial and later feedback as two distinct incidents on one claim for each organization. |
| A change in device capabilities must not revive an obsolete folder operation. | [Reconnect checks](../../apps/api/src/modules/work-session/folder-reconnect.int.test.ts) complement the [packaged local folder rehearsal](../phases/07.36-local-folders/07.36-INTEGRATION.md). |
| A transaction uses one PostgreSQL connection. | The same 56 reaction and isolation checks produced three driver warnings before the serial reads and zero afterward. A further 47 chat checks also passed without that warning. A separate [race fixture](../../apps/api/src/modules/agent-channel/tool-approvals-race.int.test.ts) now reads hashes before the concurrent HTTP decisions. All 52 checks in that rerun passed without the driver warning. |
| Pulse spending and public replies use separate quotes. | [The pricing test](../../apps/api/src/modules/model-gateway/external-pricing.test.ts) exercises the same model with one rate enabled, both enabled and one expired. [Settlement](../../apps/api/src/modules/messaging/settlement.int.test.ts) covers a lost response. The [offline refusal test](../../apps/api/src/modules/messaging/whatsapp-send.int.test.ts) keeps a queued reply blocked during decryption. |
| Reviewers need current evidence at the point of confirmation. | The [activation checks](../../apps/web/components/settings/delg-learning.test.tsx) require 14 elapsed days as well as 14 distinct dates. The [sharing checks](../../apps/web/components/files/delg-sharing-review.test.tsx) pair a local folder label with the reviewed selection, generation and versions. |
| Reads on one database connection need to finish in order. | The [session viewer](../../apps/api/src/modules/work-session/viewer-fields.int.test.ts) and [browser permission](../../apps/api/src/modules/work-session/browser-grant.int.test.ts) checks passed in a 77-test rerun. A further 45 tests, including [the 5,000-session list](../../apps/api/src/modules/work-session/list-perf.int.test.ts), passed. Neither rerun produced the concurrent-query warning. |

## Concurrent updates and access changes

The [reaction rollback tests](../../apps/web/lib/chat-reaction-rollback.test.ts) cover a second person's
reaction arriving before the first person's write fails. A lost response must also preserve a confirmed removal.
The [permission tests](../../apps/web/lib/permission-replay.test.ts) deliver one event to many readers and check
separate sign-ins. The [approval tests](../../apps/web/lib/approval-replay.test.ts) replay distinct votes while
a card and a linked task are open. Each affected view now requests one replacement after the burst. A continuing
stream still refreshes during delivery. The [mandate tests](../../apps/web/components/approvals/delg-mandate.test.tsx)
check that loss of access clears names and counts immediately, including during an older request.

The [search lock tests](../../apps/api/src/modules/search/index-lock-order.int.test.ts) exercise a mission
and a board update while indexing waits. The [activity tests](../../apps/api/src/modules/agent-channel/activity-task-order.int.test.ts)
cover concurrent task launch, evidence and replies. These tests hold the first transaction open until they can
observe the competing transaction waiting in PostgreSQL.

The [PDF viewer test](../../apps/web/components/files/pdf-viewer.test.tsx) covers zoom immediately after a jump.
Both layouts in the sharing rehearsal showed page 3 after Fit width, then page 4 and page 2 after the keyboard steps.

## What the installed gateway did

A network-isolated OpenClaw 2026.9.7 gateway ran two private helpers for one bot at the same time and
returned their results in reverse order. Stopping one left its sibling running. Stopping the parent
aborted both requests and emptied the queued mailbox. A private review used no tools and sent no public
reply, including when cancelled. The final run had zero database deadlocks. A separate read of the
disposable database matched both completed public turns to their owner's activity and found two usage
charges, one per event, with no duplicate detail. The model and connector endpoints were local fixtures.

The [activity decision](../../docs/adr/0066-files-activity-connections-work-zone.md) limits a summary to
eligible private replies when the gateway supplies one. The installed gateway did not supply one on this
channel. The two owner replies still had activity and no summary text or duration. A separate
[activity API test](../../apps/api/src/modules/chat/activity.int.test.ts) exercised an available summary
and verified that only the owner could retrieve it. The gateway ran with its ordinary channel privileges.

### Installed gateway on OrbStack

On 15 December UTC the fresh isolated run of the [production gateway proof](../../scripts/background-cell-proof.sh)
passed in 56.5 seconds. The local image inherited the pinned OpenClaw 2026.9.7 layers.
Build the channel with `pnpm --filter @ocw/openclaw-channel run build` in the isolated
checkout first. A missing build in the initial copy prevented the bridge from installing the plugin.
The second run used a new project and retained the checked root-owned files, the unprivileged
gateway and the network isolation. It verified the private review, cancellation at the upstream
provider, overlapping work finishing in reverse order, independent Stop and root Stop with a queued
message. The endpoints were synthetic. This run did not exercise real provider billing.

### Background tasks after the Work Zone recovery changes

On 16 December the combined 10-17 sources passed 53 PostgreSQL and Redis checks in 62.52 seconds with
one worker and no skips. The tests cover [private helper results](../../apps/api/src/modules/agent-channel/subagent-synthesis.int.test.ts),
[a task waiting on a session](../../apps/api/src/modules/agent-channel/task-session-wakes.int.test.ts) and
[one continuation after a completed turn](../../apps/api/src/modules/agent-channel/work-session-wakes.int.test.ts).
The 7,028 source inputs matched `af4d0152ab4ea462b7def3bc291b83be270b8b37286e01d0899689634cf82e0e`.
These application tests used synthetic devices. The installed gateway result above came from a separate run.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 \
  apps/api/src/modules/agent-channel/subagent-synthesis.int.test.ts \
  apps/api/src/modules/agent-channel/task-session-wakes.int.test.ts \
  apps/api/src/modules/agent-channel/work-session-wakes.int.test.ts
```

## Recovery during verification

Docker Desktop stopped its virtual machine when the host ran low on free space. The interrupted run
identified 35 database test files. After restarting the engine, the local rerun passed all 352 cases in
those files and three related files. The rerun used one worker and reported no overlapping driver calls.
The interrupted full run finished with 22,964 passing tests and 37 failing files. The remaining two
failures occurred while Testcontainers waited for the engine to publish PostgreSQL ports. Both failed
at startup before their memory and meetings assertions. The [stack tests](../../apps/api/src/testing.int.test.ts)
now reproduce that specific timeout after a real container starts. The fixture verifies a unique label,
retires its own unfinished container and permits one replacement. A second failure propagates.
Readiness failures, migrations and test bodies receive no retry. Seven files including both affected
suites passed 39 cases after the change. A later host restart interrupted the full rerun.

### OrbStack recovery on 14 December

The restart cleared temporary storage, including local test inputs, capture sets and receipts.
Counts above describe observed runs on earlier revisions. Missing files cannot support a new
certificate. The integration checkout and the phase checkouts survived. The recovery copy holds
the candidate, its hashes and the test inputs in a private directory outside Git. Keep future
proofs on persistent storage, including a private temporary directory for each isolated run.

The replacement engine passed the PostgreSQL 18, pgvector and Redis readiness checks. The new
test databases use isolated Compose projects and loopback ports. Nothing was migrated on a
real workspace. The first seven integration files passed 52 cases, including the reaction join,
the search backlog, delayed device events, mobile client recovery and mini-app replies.
The offline checks passed 77 tests in 15 files and 12 script checks. The separate decision
selection passed 62 checks. These selections overlap. Keep their results separate.

The full check started at 21:19 UTC on implementation tree `7c18af89e33f1554273d541225fdecd373d4eaea`.
Biome checked 6,141 files with no errors and 31 warnings. The static rules, licenses, field
checks, ownership checks and 13 TypeScript tasks passed. Vitest finished in 8,852.73 seconds
with 23,458 passes, nine skips and one failure. The PostgreSQL driver warned about an
overlapping query in the job scheduler's connection setup. The warning also appeared
independently in the worker cadence test.

The [archive extraction test](../../packages/browser-engine/src/unzip.test.ts) expected
mode `0755` when the process mask restricted a newly created executable to `0700`. The
failure reproduced with masks `077` and `027`. The corrected test compares both extracted
files with independent control files created under the same mask and checks owner execution
separately. All seven cases passed under each of `077`, `022`, `027` and `002`. The
extractor and the machine's permission defaults are unchanged.

The repeat started at 23:51 UTC against implementation tree
`b6391744166af2f017d41be4dba0dbe9e3484a64`. Including the local LinuxKit kernel lookup
for the macOS service guest gives `fcf7e7fc8f0069e8a38dc5372e3c2d9b04979273`.
The 31 reviewed changes and that one host fixture are also in the browser proof copies.
The separate device protocol work has its own build and verification record.

The local `pnpm verify` repeat finished successfully on 15 December at 02:34 UTC.
Biome checked 6,143 files and reported 31 warnings. The static rules, licenses, field
checks, CODEOWNERS and all 13 TypeScript tasks passed. Vitest reported 23,465 passes
and nine skips across 2,275 passing files and one skipped file in 9,703.84 seconds.
The separate browser, broker and packaged client checks have their own records.
This run predates the later fixture changes and the work in phases 8 and 9.

The next `pnpm verify` ran with OrbStack from 14:48 to 17:48 UTC on 15 December.
It passed on the eight-file update to that implementation tree, with source digest
`b40e99560141de7fdc03af8e471a6c1a6dd8f8a5f5c456116238ca361b9164b8`. Biome reported 31 warnings across 6,143 files.
The static checks and all 13 TypeScript tasks passed. Vitest passed 23,465 tests
with nine skips in 10,746.26 seconds, across 2,275 passing files and one skipped file.

The two [mini app proof](../../e2e/support/mini-app-proof.ts) inventory changes
arrived after that run started. Their four focused tests, E2E types and both
protected replays passed separately. The checkout after those changes matches
the [replay digest](#integrated-agent-and-meeting-replay-after-the-mini-app-inventory-update).
The next local runs include the device and desktop changes.

The eight handoff manifests contained 3,626 entries on this candidate. They covered 3,078
distinct paths, of which 265 appeared in multiple manifests. Each entry resolved to a file.
The comparison distinguishes identical files from paths reconciled during integration.
It checks presence and provenance. Functional checks below cover the changes to behavior.

### Agent and realtime access on OrbStack

The 15 December repeat on `3516406252d2761d8c6c6af98867e986cfc099bc18dc01dc26a577bb1d5a1d4c` passed the [protected Agent gate](../../scripts/chmu-agent-gate.mjs).
Both browser projects passed all 17 groups. The initialized setup dependency skipped once. Four real-time
access cases and one Electron smoke covered both loss orders, the main dock and the separate chat window.
All 1,328 measured cases were distinct and passed on their first attempt.

The six original synthetic captures passed visual review. The disclosure check scanned nine files
including those six images, with eight probes and eight controls. The [evidence checker](../../scripts/chmu-evidence.mjs)
returned `web-passed` from both the proof checkout and this branch. The final private manifest has SHA-256
`9b1c76033824dcacffe5af9ebc260e0ded0dc82979efd9502398b70b175e4bab`.

A previous full run reached the expected count but its macOS Electron screenshot contained an embedded
monitor profile. The checker correctly refused it. The protected launch now requests sRGB and checks
the original PNG chunks and checksums before accepting any capture. A later run lost keyboard focus when
the follow-up sources response replaced the selector. The fix preserves the same control while loading.
The separate two-layout check exercised this order across 26 profiles before the complete repeat.
The [replay procedure](../phases/07.39-chat-meetings-usage-and-mobile/07.39-REPLAY.md)
requires fresh evidence when these sources change. The mobile browser checks do not qualify an installed app.

### Focused chat and meetings on OrbStack

The separate run used the same source digest as the Agent replay above. All 34 desktop and
phone cases passed. Review covered 53 distinct original images. The disclosure scan accepted
54 files with eight probes and eight controls. The focused manifest has SHA-256
`e70d5365fe147ffc62084ca652ed16398f4cf140a0ec330aa3a610a40ab5ab87`. Its cases remain separate from the 1,328 Agent entries.
This run covers the responsive browser. Physical notification delivery remains open.

### Rejected device handshake

During the first protocol task, a second connection for the same paired device sent an unsupported
version followed immediately by a valid hello. The API rejected the first frame with 4426 and then
accepted the queued frame on the closing socket. The device list still said online, but the
original connection had closed. The [regression](../../apps/api/src/modules/device/drain.int.test.ts)
reproduced this on the combined implementation and failed on the original connection's state.

The [Device Link handler](../../apps/api/src/modules/device/link.ts) now requires an open socket
before it processes a hello. The first connection must accept a heartbeat and acknowledge a
fresh shutdown marker both before and after the rejected handshake. The test also checks the
rejection code and the owner's device list. All 35 cases across drain, authentication, pairing
and browser link passed on the corrected candidate. API typechecking and scoped Biome passed.
The change followed the start of the full check and needs the next combined run.

### Packaged folders on the replacement host

The ad hoc signed macOS arm64 application passed a clean archive round trip with a separately
paired Linux arm64 service. The test checked the returned diff, applied the selected changes on
the originating desktop and checked the resulting bytes. It took 39.7 seconds with no retry.
The service used the recorded adapter on the [isolated guest](../phases/07.36-local-folders/07.36-SERVICE-FIXTURE.md#orbstack-recovery).
After the rejected-hello fix, a forced restart during Stop failed on the small guest. Its kernel
reported an out-of-memory kill. The [test launcher](../../apps/desktop/e2e/support/folder-vfkit.py)
now allocates 768 MiB. The same Stop case passed, along with the nine other interruption cases and
the archive round trip. The 390-pixel capture passed in that group. The 1440-pixel attempt timed
out before materialization. A separate paired capture run passed at both widths. The cause of that
last timeout remains unconfirmed. Four authenticated web journeys also passed on the initialized
fixture, which skipped first-run setup.

The private review covered 24 packaged and 20 web images. All 44 hashes were distinct and the
review inventory digest was `0fb06a2e2bbaad09dbf3e33d2e78163a5940cd619d177ea8d9dc2a7d4c28c500`.
The packaged Git journey and its four previews still require a qualifying Git at a supported
location. The separate test installation does not establish that the package can find Git.

## Combined browser and desktop checks

The [delivery queue](DELIVERY-QUEUE.md) separates completed implementation work from release checks.
The first four accepted regression groups covered 121 application cases across 26 specifications.
Each group had a fresh setup. Three cases target a different viewport. A later seven-specification
group passed 45 application cases and one setup, including the Settings module order and the
structured-record and raw CSV views. These are partial results from two builds. A subsequent full
run must include any affected specs when a shared component changes.

### Files and search in one workspace

On 15 December the mixed run on tree `7c18af89e33f1554273d541225fdecd373d4eaea`
passed 42 desktop and 40 phone cases after one setup. Both desktop shortcuts ran on
desktop only. The six spec digests for Files, file actions, viewers, file history,
search and internal search matched the integration checkout at 22:57 UTC.
The [search fixture](../../e2e/support/search.ts) waits for real results including a
saved file and its Spanish synonym. The jobs ran behind the Files workload in the same
database. The [backlog test](../../apps/api/src/modules/search/sweep-backlog.int.test.ts)
checks the scheduler separately.

There were no retries. The private receipt digest is
`63d119d3ecfd535752d7a4394486d60082eb9a381431463d1fcbf5a53fb2a1e5`.
The cases overlap the browser groups below and the delegation regression report.
Keep the counts separate and rerun affected cases when the tested paths change.

### Combined local verification on 16 December

The local `pnpm verify` run on source digest `305d7d3a248d6c4145eea2fda6a807898547a58affc0552a59b8b08f38685902` finished at 03:03 UTC with 25,337 tests passing, 91 failing and 15 skipped. The failures spanned 28 files. The combined candidates that followed included caller, migration and application corrections.

The next full run used OrbStack and a local checkout without a remote. Its 7,022 non-planning files matched digest `c16b07ed1ae7716feda3612ce8a287247a0b02627f37b2be5c5765634818894e` before and after verification. This included Work Zone through 10-14. The local index tree was `368491bb48348283c5d090e340355753011ec1b0`. Between 12:20 and 15:39 UTC, Biome checked 6,345 files with 35 warnings, the repository checks passed including 1,207 package versions, and all 14 type tasks matched local cache entries. Vitest ran for 11,899.76 seconds. It reported 25,527 passes, two failures and nine skips across 2,352 passing files, two failing files and one skipped file. The command exited with status 1.

Both failures were in Work Zone. The [creation test](../../apps/web/components/work-zone/new-session/surfaces.test.tsx) now checks that two ordered uploads reach one prompt with a distinct operation ID. The [refresh test](../../apps/web/lib/use-work-live.test.ts) checks the active editor with both a missing and an empty prompt list. It reproduced the error before the refresh fix. The [follow-up](../phases/10-worksession-core/10-VALIDATION.md#local-verification-through-10-14-and-follow-up-through-10-21) passed 194 checks across five files on the later revision. Full local verification of the combined session work is scheduled for [10-27](../phases/10-worksession-core/10-27-PLAN.md). No external CI ran.

### Combined browser receipts on 15 December

Eleven isolated groups passed 628 application cases in 77 specifications plus 11 setups,
with zero retries. Each of the 33 viewport exclusions has a passing counterpart in the
other project at the same file and line. The totals below exclude setup and earlier
diagnostic runs. In particular, the six cases from the focused connector repeat are
already included in the 76 connections cases.

| Group | Desktop | Phone | Viewport exclusions |
| --- | ---: | ---: | ---: |
| Files and memory | 58 | 57 | 1 |
| Sandbox, attachments, skills and HR | 45 | 34 | 11 |
| Bots, messages, Agent and cards | 27 | 24 | 7 |
| Connections and tools | 38 | 38 | 0 |
| Approvals, notices, schedules and board agents | 66 | 64 | 2 |
| Work Zone projects and proposals | 30 | 30 | 2 |
| Work Zone controls and device access | 9 | 10 | 1 |
| Work Zone ownership, policy, sidebar and teams | 24 | 17 | 9 |
| Files and activity, first visual group | 11 | 11 | 0 |
| Files and activity, second visual group | 5 | 5 | 0 |
| Memory growth, both widths inside one project | 25 | 0 | 0 |

Ten groups covering 577 application cases recorded the same production web build.
The 51 bot cases have a separate record below. These are independent fixture runs.
Their totals overlap the per-phase reports and must not be added to them again.

In the [phone attachment test](../../e2e/tests/bot-attachments.spec.ts), the old height
check measured the whole composer. It now measures the action strip while retaining
separate checks for the editor and controls. The [connector sheet](../../apps/web/components/connectors/connector-setup-sheet.tsx)
now provides a 44-pixel link target below the large breakpoint. The focused layout
check failed before this change. The follow-up addresses the real link in both themes.

#### Visual review

The [memory review](../../e2e/tests/memory-growth-meter.spec.ts) first stopped on a link
that the responsive layout replaced during scrolling. The repeat uses the shared helper
to find the mounted link and checks visibility again. All six specifications passed
with keyboard and touch checks. The 18 states at 390 and 1440 pixels in both themes
produced 72 distinct decoded images. The private index has SHA-256
`9c3500e7350d5ab87112a50a676abf85a89e06768c758d70d7a3084225cd5461`.

The two Files and activity groups produced 268 distinct decoded images covering 67 states
at the same widths and themes. Their private index has SHA-256
`a5c2bddec7be480591c11a8b04fc4b4605c4fddd9f712b43cd5ed334011a9937`.
Review covered all contact sheets and enlarged views of the connector page and the
focused tool list. The screenshots and local account fixtures stay outside the repository.

### Bots, direct messages and the Agent section on OrbStack

The first nine-specification run exposed a fixture that saved a synthetic Anthropic key with
the default upstream endpoint. Five title attempts reported `invalid_credential`. Only synthetic
data and a dummy key were involved. Treat those calls as potential outbound requests. Omitting
the Bots spec restored the mobile title and the following scenarios. The changed
[Bots fixture](../../e2e/tests/bots.spec.ts) keeps the real form and request, supplies the
isolated fake model origin and checks the stored endpoint. It rejects a pre-existing remote
configuration. Both runs with that change recorded zero credential errors or title fallbacks.

The next mobile test encountered a team bot and a personal agent both called Nova. The
[scheduled run](../../e2e/tests/agent-section.spec.ts) selects the personal option by its
full accessible name and asserts the saved agent ID and personal scope. The final run
passed 27 desktop and 24 mobile cases plus setup, without retries. The seven viewport
exclusions cover the desktop and phone header pickers, four dock layouts and the desktop
tracer. The two updated test files passed E2E typechecking and Biome.

The run used the same web build with fresh data. Its test inputs differ from the tree
used to start the full repository check. Run the full check again after incorporating them.

```sh
bash scripts/e2e-isolated.sh --rebuild-web bot-activity.spec bots.spec personal-bots.spec \
  dms.spec team-bot-dm.spec agent-section.spec agent-chat-header.spec agent-dock.spec \
  agent-cards.spec --project=desktop --project=mobile --workers=1 --retries=0
```

### Approvals, notifications and legacy clients

On 15 December the combined nine-specification group passed 66 desktop and 64 phone cases
plus setup. The two omitted phone tracers ran on desktop. The same build exercised the
held second decision, live changes to approval policy, notices, scheduling, board agents
and skill delivery. The desktop and phone [connector setup](../../apps/web/components/connectors/connector-setup-sheet.tsx)
selection also passed six cases after the mobile action reached 44 CSS pixels.

The separate [keys and quorum run](../phases/07.35-keys-mcp-and-quorum/07.35-VERIFICATION.md)
bound 194 application passes to one source, with 16 setup and teardown cycles, 12,743
assertions and 60 inspected crops. Two earlier phone submissions missed the expected local
login. The corrected fixture waits for the active session's measured viewport and checks
the pointer target before submitting. The original 20-second limit and server counter remained.

The [mini app check](../phases/07.37-mini-apps/07.37-PROOF.md) passed all 29 feature profiles
and 52 of 53 profiles overall. The isolated source viewer incorrectly named the selected JSON
file. The combined viewer passed ten desktop cases, including the actual filename and PDF
position after zoom. That result belongs to a different build. The strict 53-profile check
still rejects the incomplete isolated record.

### Mini apps on the combined build on 15 December

The separate integrated run passed **53 of 53 profiles** on build
`6f3de42930641e66898095cca6b5e67ed1499757af01601f6dd053bc0c84026e`.
The strict checker verified 175 executed cases. The ten viewport exclusions each
have coverage in the paired layout. Both the JSON filename and PDF position checks
ran on this build. All 96 required images and 20 supplemental images were reviewed.
The required review manifest has SHA-256 `13eb5fc0299fefe87692586d69f8055cae878ea8ba4106da6046a3451b2fbf53`.

The initial inventory rejected the second realtime access test. Discovery of all
22 legacy spec files confirmed this was the sole count change. The corrected inventory
requires both live removal and removal during initial subscription. Its regression
failed before the change and all four checks passed afterwards. The shortest gap
between accepted runs was 6.205 seconds. The earlier 52-profile result stays separate.

A Git fixture inherited the integration checkout's overrides during one rejected run.
The temporary commit was backed up and only the affected branch was returned to its
prior tip. The staged tree and pending changes were checked against the originals.
The accepted repeat used a private repository without those overrides. An additional
fixture regression in [08-21](../phases/08-device-trust-protocol-and-work-zone-permissions/08-21-PLAN.md)
covers an inherited repository, work tree and index.

### Shared files, settings and responsive navigation

A protected smoke test used the real Electron 44.4.5 executable with a temporary home, a mock
keychain and a local workspace. The dedicated [desktop check](../../apps/desktop/e2e/shared-file.ts)
opened an authored note through a viewer grant in the main window, pinned it and opened a detached
viewer. Only the 12 shared bridge methods were exposed in the child. The owner revoked the grant.
Both views discarded the name and content, restored focus to the recovery action and rejected a
download using the former generation and version. No screenshot of the shared note was retained.
The [positive export check](../../apps/desktop/e2e/personal-export.ts) passed on the combined
candidate on 14 December at 22:14 UTC. Electron enrolled a synthetic device through the
isolated API and confirmed its identity. The profile submitted one direct form POST to that
API. Electron saved the archive once without navigating away. Its size and SHA-256 matched
the ready export. Both the main window and the detached viewer lost access on revocation.

Two distinct defects prevented the first download. The protected desktop had enrolled
against a different API. After correcting enrollment, the host page still refused the
cross-origin form. The page now allows the configured API's export path in its form policy.
The isolated viewer retains its separate policy. The configuration and export tests first
reproduced three failures and then passed all 38 cases. The smoke waits for actual focus
and confirms the chosen device name before pairing.

The same run passed four [realtime cases](../../e2e/tests/realtime-access.spec.ts).
Removal during an initial history read could cancel that read before a subscription was
established. On a denied refresh the formerly visible channel now loses its private label
and focuses the neutral heading. A first visit without access remains indistinguishable
from a missing message. The desktop and phone projects covered both this race and removal
from an established subscription. The related web selection passed 35 tests.

The settings, team and project checks exercise the heading levels of standalone and nested views.
A browser accessibility check also identified repeated names for the payment progress and settled
route tables, two unnamed sidebars, and controls outside landmarks. The fixes preserve the
keyboard operation of the menus and resize control. The [team page tests](../../apps/web/components/teams/team-page.test.tsx)
include both the page and the embedded organization detail. The [route progress tests](../../apps/web/components/hr/month-progress.test.tsx)
and [thread panel tests](../../apps/web/components/chat/thread-panel.test.tsx) cover their distinct
names. The second [combined browser run](#combined-browser-receipts-on-15-december)
covered both desktop and phone. It passed the 14 [month](../../e2e/tests/hr-month.spec.ts)
cases, six [team](../../e2e/tests/teams.spec.ts) cases and 12
[project](../../e2e/tests/work-zone-projects.spec.ts) cases. The
[thread Stop test](../../e2e/tests/agent-dock.spec.ts) also passed in both
layouts, including light and dark accessibility checks on the open panel.
The four spec digests matched the recorded inputs. These cases are already
included in the 628 application cases above.

## Delegation and sharing across phases

A combined run of the sixteen suites below passed all 160 tests using disposable services.
The suites cover the 07.35 and 07.38 boundary in the same schema, including direct grants, a shared
reader set, generation changes and a subsequent loss of access. The earlier isolated counts still
describe their own revisions. Do not add these results to those counts.

- The [upgrade path](../../apps/api/src/upgrade.int.test.ts), [tenant inventory](../../packages/db/src/rls-isolation.int.test.ts),
  [schema](../../packages/db/src/delg-schema.int.test.ts), [isolation](../../packages/db/src/delg-isolation.int.test.ts)
  and [reapplication](../../packages/db/src/delg-upgrade.int.test.ts) exercise one migration chain.
  The inventory distinguishes a missing table privilege from a row rejected by RLS.
- [Organization policy](../../apps/api/src/modules/organization/module-access.int.test.ts),
  [module enforcement](../../apps/api/src/module-access-enforcement.int.test.ts)
  and [API isolation](../../apps/api/src/delg-isolation.int.test.ts) exercise protected rule changes.
  Turning a module back on removes only denials traceable to its switch. Independent denials remain in force.
- [Tool calls](../../apps/api/src/modules/agent-channel/delg-sharing-tools.int.test.ts),
  [search audience](../../apps/api/src/modules/search/mcp-shared-audience.int.test.ts)
  and [MCP transports](../../apps/api/src/modules/search/mcp-shared-transports.int.test.ts)
  exercise requests using the actual recipient's authority.
- [Chat references](../../apps/api/src/modules/chat/delg-sharing-references.int.test.ts),
  [generated origins](../../apps/api/src/modules/files/delg-provenance.int.test.ts),
  [share origins](../../apps/api/src/modules/files/delg-sharing-origin.int.test.ts),
  [learning exclusions](../../apps/api/src/modules/chat/shared-learning-origin.int.test.ts)
  and [the reaction reader](../../apps/api/src/modules/memory-growth/memory-growth-reaction-join.int.test.ts)
  check provenance and consent. The last check ran with `OCW_REQUIRE_REACTION_JOIN=1`.

A separate selection passed 119 checks in 29 test files. Run the integration selection with
`OCW_REQUIRE_REACTION_JOIN=1 pnpm exec vitest run --project integration --no-file-parallelism`
followed by the paths above. Keep standalone counts distinct from the combined repository check.

### Shared access and export on OrbStack

On 2026-12-15 UTC the six [delegation and sharing journeys](../phases/07.38-delegation-and-sharing/07.38-VERIFICATION.md)
passed 18 applicable cases and setup. The browser used a dedicated local public host and disposable
services. The final export test waited for the ready button, changed the source and observed denial
both in the browser and in a repeat request from that session. Both requests returned HTTP 409.
The [independent checker](../../scripts/delg-evidence.mjs) accepted 160 individually reviewed
captures from 40 states at 390 and 1440 pixels in both themes. The stale response after reviewer
removal left no former identity, approval row or badge and focus returned to the recovery heading.

Three groups of 16 inherited specs passed 179 applicable cases. All 91 desktop and 88 phone
cases passed. The Files and Search keyboard shortcuts and the approvals tracer ran on desktop
only. Shared chat readers could export while all owner-only actions remained absent. The first
attempt had expected the reader to have no menu. The corrected check opens it and verifies the
available actions. Setup, exclusions and superseded attempts are recorded separately.

The local validation selection passed 166 focused integration tests across 97 files and 790
additional integration tests across 69 files. Separate checks passed 119 unit, 60 web and 77
synthetic model tests, 4,018 unit and 438 web regressions, 13 typechecks, lint on 700 files and
the whitespace check. Keep these overlapping results separate from the repository total.
The private review manifest has SHA-256 `0276a5b0e73bea72b31f4304260bfcbc6d769a41e115ca54b1a776ed3ed6aefd`.
The local counters have SHA-256 `4e9fa5d9ad3ffa9fdd52cc5d26d87c11d75917768b043cf25388ceb34bb6e317`.
The browser groups used recorded fixture changes over the integration source. A physical platform
review and qualification of the operator's actual public host remain open.

### Integrated Agent and meeting replay on 15 December

Both protected runs passed on source `b40e99560141de7fdc03af8e471a6c1a6dd8f8a5f5c456116238ca361b9164b8`. The Agent run covered
34 groups across two widths, four realtime cases and the Electron smoke.
All 1,328 observations had distinct keys. The six synthetic images passed review.
The Agent receipt has SHA-256 `7792f5508d447c86f6dcc28b1b49f12823a0caefd90907b5361a2923349bd836`.
The separate run passed all 34 cases for chat, meetings, quotes, exports and usage.
All 53 reviewed images matched the manifest, SHA-256 `8f10a0aba4a0fb108f60fd052a04b53f4dd123ef194edd5fba87543cc96392b3`.
Both scans included eight probes and eight controls. These results cover responsive
web and the desktop smoke. They leave native build and delivery checks open.

### Integrated Agent and meeting replay after the mini app inventory update

Both protected runs passed on source `5a74af282695e58863df751c89bf6ee7bdff2a39941c28971efc2cad4670ad02`. The Agent run covered
34 groups across two widths, four realtime cases and the Electron smoke.
All 1,328 observations had distinct keys. The six synthetic images passed review.
The Agent receipt has SHA-256 `c7b8baa01826203697decc1d0dea5912dcff92cb151c252e9ac61ab592008a23`.
The separate run passed all 34 cases for chat, meetings, quotes, exports and usage.
All 53 reviewed images matched the manifest, SHA-256 `7a7d671d66b99cc384302a3c2c68528f3d1b3c70c2057cdf5ce02d27b4c2c9d2`.
Both scans included eight probes and eight controls. These results cover responsive
web and the desktop smoke. They leave native build and delivery checks open.

### Work Zone desktop on 17 December

The [foreground replay](../phases/11-work-zone-ui/11-VALIDATION.md#electron-foreground-follow-up-on-17-december) passed after activating the test window. The real Electron client dispatched once to each controlled destination. This covers the bundled desktop path with synthetic editors. Installed editors and operating system notification delivery remain open.

### Combined local checks on 17 December

The first full `pnpm verify` with phases 11 and 12 used 7,239 product inputs, digest
`4c69e8f37c417ebfdb4c573a223c41f6898ae5783a27640e7cdec28c199d6401`.
Lint, the repository guards and all 14 type tasks passed. Vitest reported 26,806 passes,
15 failures and nine skips across 2,445 files in 12,410.76 seconds. The local mirror had
no remote. The failed groups now pass in focused runs. The memory test validates each
HTTP date separately and compares all other headers. The chat launch path uses the
shared conversation kind check. The terminal verifies its access before output. Board
tests include the query provider that the menu uses. A full run on the corrected source
remains outstanding.

Two protected runs used product digest
`f1c8fc79420ddd0f7d95740f92eebbe998e4071181c27f244b9076ea9f5bd56d`.
The Agent check verified 1,328 distinct results across 34 groups, four real-time cases
and the two desktop observations. Each observation took one attempt. Six synthetic
images passed review. The other 34 cases covered quotes, exports, meetings, chat
and usage with 53 reviewed images. This covers Electron and responsive web.
The [mobile dependency review](#mobile-dependency-recheck-on-16-december) still applies.

The two [chat handoff checks](../phases/12-artifacts-chat-work-zone-and-mvp-2-acceptance/12-32-PLAN.md)
used one production web build and 7,243 inputs with digest
`0bf27bf10153bd99d107c2dbcb1f63d5c54b7e488f661224a3b6db928d27fe27`.
Chat and Agent Cards passed six cases plus setup in 261.463 seconds. Chat, multiplayer
AI and Work Zone passed six plus setup in 359.805 seconds. Both included desktop and
phone. The runs share the chat scenarios. A selected reader leaves the results list,
so the picker returns keyboard focus to the filter. Both projects exercised reverse
keyboard navigation and server refusals for non-readers. Permission fixtures restore
the original role after testing.

The next combined version used 7,250 inputs, digest
`45719aa6b7eed895c7a79df2084ae97e941f792036778c85aeab1615e6abbaab`.
The desktop continuity test passed on the real development Electron build with a
synthetic owner and mock keychain in 69.606 seconds. Archiving can cause the access
change to cancel the original response. The dialog waits for the current reader's
replacement detail before leaving the page. It never repeats the write. The two web
suites passed all 133 cases, including a second read superseding the first, unavailable
detail, different viewers and withdrawn access. This leaves signed installations,
physical sleep and wake, and cross-platform release checks separate.

The [device compatibility check](../phases/08-device-trust-protocol-and-work-zone-permissions/08-28-SUMMARY.md)
passed 316 cases on PostgreSQL and Redis. The [protected store checks](../phases/08-device-trust-protocol-and-work-zone-permissions/08-29-SUMMARY.md)
used synthetic custody. The 330 daemon, service owner and handover tests include
the ordinary self-update path and refusal under a protected launch. Qualification of
an independently administered host remains open under [ADR-0100](../../docs/adr/0100-linux-service-device-provider.md).

## Release checks still open

Before the [integrated repeat](#agent-and-realtime-access-on-orbstack), the protected Agent rehearsal passed on source digest
`6efc76913fccd0294c2e989aab721f8fb8b834a5543a90b279cbc4b8261f6c8d`. The runner checked 17 groups in
each web layout, two Electron windows and four channel access cases. Its evidence validator accepted 1,328
distinct observations from one run. Prior attempts exhausted the per-owner turn budget and the workspace
draft allowance. The successful run used fresh synthetic accounts and a new disposable project, with both
limits unchanged. Recheck any subsequent source changes with the [evidence validator](../../scripts/chmu-evidence.mjs).
The [replay procedure](../phases/07.39-chat-meetings-usage-and-mobile/07.39-REPLAY.md) creates a fresh
synthetic workspace and requires a separate visual review. The private images and raw observations stay outside this repository.

The [messaging image](../../infra/messaging/production-image.mjs) built from the combined sources passed
both offline startup checks on Linux ARM64 as UID and GID 10003. The image ID was
`sha256:842d3beab54c951eca8d2e5cfce98e6730d5ca7926121897f647e6a681a82360`.
The [lockfile check](../../infra/messaging/package-review.mjs) matched 97 archives including 29 additions
and the five explicit decisions. Installation scripts stayed disabled. Live delivery remains unverified.

A rehearsal of this build passed the two-worker broker test, the installed OpenClaw test and two
independent browser passes. Each browser pass ran five desktop and five phone scenarios on local
fixtures. The 32 reviewed images cover eight states at both widths in both themes. Account labels
were masked, text reflowed on the phone and conflict and opt-out notices stayed readable. The tests
checked keyboard order, return to the thread and focus on the safe cancellation action. All five
checks of the rehearsals and operator instructions passed without skips. The images stay private.

The cell check also exposed a directory permission error in a plugin compiled under a private umask.
This rehearsal used a readable output mode only inside the isolated plugin build. A separate image
probe checked that the copy step makes the plugin readable to the unprivileged runtime even when the
source directory is owner-only. The following integrated runs checked that copy step.

The next combined image, `sha256:ef02ceb64ad9ef8a646b36d1e8993e9442858d54669f373f69c4f633f0000177`,
passed both offline startup checks with the same unprivileged account. Its source identifier is
`d077f8103e28812fa65011686b75cd51a9d834e36b396fb28fed9e1cb7921b94`.

The OrbStack replay used a private umask of 077 and source
`07305368541b83eb33ec484cd998073cef3129c46172073151d660ffc9705738`.
Image `sha256:002fca219a6d0012ce3bfb0612c4e2bd964f6dfa267505ff1b7aacbb4fa07a29`
passed both offline checks as 10003:10003. Setup, the local broker and installed OpenClaw
passed. The two independent browser runs passed ten cases each. The [evidence check](../../infra/messaging/evidence.test.mjs)
and [operator checks](../../infra/messaging/runbook.test.mjs) passed all five cases after the
mirror received the matching planning records. All 32 reviewed images remain private.
This used synthetic conversations and local providers only.

The [mobile review](../phases/07.39-chat-meetings-usage-and-mobile/07.39-NATIVE-REVIEW.md) checked 382 exact
versions, including the six direct pins. All 319 unavailable download
counts were recovered. Of the 114 entries that still need a decision, 112 are recent, one lacks a published
repository and one has both findings. The other 268 passed.

An independent read-only inspection matched the registry SHA-512 integrity, package name, version and
declared license of all 382 archives. The compressed payloads totaled 172,518,169 bytes, with 20,467
files totaling 431,190,852 bytes before compression. This measured the packages only. It excludes build
outputs, simulators and platform tools. The inspection ran no package code. Both missing repository fields
were also absent from the published package manifests. The proposed graph stays outside the workspace
lockfile pending the
[package review](../phases/07.39-chat-meetings-usage-and-mobile/07.39-VALIDATION.md#package-and-security-gates).
The review used a 1,213-package baseline. The combined lockfile retains those archives and their digests,
adds the 29 reviewed messaging archives and explicitly blocks the Baileys install script in the workspace policy.
A comparison with the [mobile package list](../phases/07.39-chat-meetings-usage-and-mobile/07.39-NATIVE-ARTIFACTS.tsv)
found no overlap with those 29 additions. A future mobile proposal must use the current baseline and pass all
checks again. The responsive web result does not cover an installed iOS or Android app or delivery to a physical phone.

### Registry signatures and published build records

On 16 December, a read-only check of the [382 recorded versions](../phases/07.39-chat-meetings-usage-and-mobile/07.39-NATIVE-ARTIFACTS.tsv)
matched each package name, version and archive integrity string to its [npm registry signatures](https://docs.npmjs.com/cli/v11/commands/npm-audit/).
All 532 signatures verified with the [registry keys](https://registry.npmjs.org/-/npm/v1/keys) valid at publication.
Changing the version caused all 532 checks to fail.

The registry advertised build provenance for 190 versions. For each of those, the verifier supplied with npm
11.19.1 (Sigstore 4.1.1) verified the build statement and the publication statement. Each signed subject
matched the versioned package URL and the recorded archive SHA-512 digest. All 380 checks rejected an
altered subject. The remaining 192 versions had no advertised build statement. The checks used public
metadata and executed no code from the proposed packages. They establish which archive each statement
covers. The following check uses the later integration lockfile.

### Mobile dependency recheck on 16 December

The [updated inventory](07.39-NATIVE-RECHECK.tsv) covers 386 exact releases, including two React
entries already in use. It records the release date, weekly downloads, license, declared lifecycle
commands, registry integrity and published links for each one. The earlier inventory remains a
record of the proposal made before the messaging and protocol changes.

The first lockfile-only resolution would have changed five existing projects and replaced six
peer snapshots. A filtered resolution still changed the root test dependencies. Both were set
aside. In a separate copy containing only workspace manifests and policy, the next comparison
retained every existing row and followed the new mobile importer's dependencies through their
exact peer snapshots. It added 384 archives and 384 snapshots. The 15 existing importers, 1,242
archive entries, 1,243 snapshots and package manager settings were unchanged. There is one React
version. After normalizing row order, pnpm 12.8.1 reproduced the same bytes offline with
`install --offline --lockfile-only --ignore-scripts --frozen-lockfile`. The copy has no installed packages.

| Input | SHA-256 |
| --- | --- |
| Original lockfile | `20faf1ad50122cd6c3d60a7eeb3aa7bd305b4f3dac8565bc048da422e3a2a0ba` |
| Workspace policy | `89fe74efe0a87470c9136615dda93bc3453aca7d3b34d6b4db03d74d9edfe6fb` |
| Isolated candidate | `bbe0124efbf4bac6a9115c1d2623efdad64c86a4a1e5e10d5c68e5e765042d1d` |
| Updated inventory | `d3bb2eb94e234e12374b4264cee93b84542d429c4ddd0360f33dd851435fef5d` |

Of the previous releases, 357 matched by name, version and integrity. The other 25 are absent.
Inspection of the 29 new archives matched all SHA-512 digests, package names, versions and licenses.
The 543 registry signatures and the published build and publication statements for 195 releases
verified against the corresponding archives. The other 191 releases had no advertised build
statement. The checks rejected altered versions and subjects.

The exact version check returned 262 OK and 124 SUS. Of those flagged, 122 were recent releases
only. The registry omits the repository for `@expo/sdk-runtime-versions@1.0.1` and
`@expo/ws-tunnel@2.1.1`. The latter is also recent. Each flagged row links the exact package
and archive for the [required human review](../phases/07.39-chat-meetings-usage-and-mobile/07.39-VALIDATION.md#package-and-security-gates).
There are also 13 declared prepare commands, nine prepublish commands and five license expressions
outside the literal list in the [audit](../../scripts/chmu-package-audit.mjs). Check these and the
native plugins before any installation. None of these commands ran. The workspace lockfile is
unchanged and the mobile client remains inactive. Recheck the exact inputs and the current web
evidence before enabling a build.

### Archive and plugin comparison on 16 December

A separate read of the 386 immutable archives matched each published SHA-512 value, package name,
version and license to the candidate. The archives contain 21,552 files, totalling 178,016,306
compressed bytes and 449,843,283 unpacked bytes. The archive counts include the 23 releases without
a published size in the first inventory. All reads used the proposed lockfile and inventory hashes
above. No installer, lifecycle command or third-party plugin ran.

The mobile importer reaches 520 archives, including 134 additional packages already in the workspace.
Node 24.22.1 matched all 355 declared Node ranges. The 108 resolved peer entries in the lockfile met
their ranges. The other 16 peer entries were optional and absent. Two versions of `debug` have a
lockfile-only optional `supports-color` peer, satisfied by 7.2.0. The Expo archive declares
`@expo/dom-webview` as a peer and the snapshot supplies it directly at 58.0.2.

Thirteen archives include an Expo module descriptor. The [plugin inventory](07.39-NATIVE-PLUGINS.tsv)
records the SHA-256 of five `app.plugin.js` entry points and all 19 JavaScript files under their
`plugin/build/` directories. To reproduce, match each package and version against the
[archive inventory](07.39-NATIVE-RECHECK.tsv), verify its SHA-512, then hash the named files relative
to the package root as raw bytes. Each entry points to an included module. The application explicitly
selects Secure Store and Notifications alongside its two local plugins. The checks confirm the
published options used for Face ID, backup, the Android notification channel and iOS remote
notifications. The resulting native manifests still need a build and inspection.

The 13 prepare and nine prepublish declarations match the inventory. No archive declares a
preinstall, install or postinstall script. A broader check also found a `dependencies` script in
`is-core-module@2.18.0`, plus 13 prepublishOnly, 11 prepack and three postpublish declarations.
Keep scripts disabled. These observations leave the existing review decisions in force, including
the five license expressions outside the package check and the 124 releases awaiting human review.

### Platform source checks

The offline mobile checks cover 58 client tests and two native contract tests. A native reply
with an unexpected field had previously passed validation. A missing result could also leave a call
waiting for its timeout. The bridge now validates the entire envelope before reading its status or
body. A malformed response rejects immediately, clears its timer and leaves other requests alone.

A separate check compiled declarations for the Expo elements used by the iOS module and checked
the three Swift files against the Apple simulator SDK with warnings treated as errors. A deliberately
invalid window assignment failed. Kotlin source analysis used the available platform 36 reference
and temporary declarations for the missing libraries. The two deliberately invalid expressions were
the only errors after making the zero-argument handlers explicit. The iOS response-size guard now
retires the matching task before releasing its lock, so a reused ID cannot cancel a newer request.

Those local checks used substitute declarations. They do not establish compatibility with the installed
libraries or qualify either client. Android platform 37 is required for the intended build. It was
absent from the local SDK. No native packages were installed, no app binary was built or launched
and no device received a push notification.

## Focused local reproduction

Use the repository Node and pnpm versions and disposable services. Run the database commands below one at a time.
The browser commands in [the memory validation plan](../phases/07.29-memory-that-grows-and-learns/07.29-VALIDATION.md#v8--local-verification)
require an isolated test project. Messaging, device pairing, public origins, synthetic history and native smoke tests
have separate environment checks. Keep their private reports outside Git.

```sh
export VITEST_MAX_WORKERS=1
OCW_REQUIRE_REACTION_JOIN=1 NODE_OPTIONS=--trace-deprecation pnpm exec vitest run --project integration --maxWorkers=1 --no-file-parallelism \
  memory-growth-reaction-join.int.test.ts memory-growth-reactions.int.test.ts \
  packages/db/src/rls-isolation.int.test.ts packages/db/src/delg-isolation.int.test.ts
NODE_OPTIONS=--trace-deprecation pnpm exec vitest run --project integration --maxWorkers=1 --no-file-parallelism \
  apps/api/src/modules/chat/team-mentions.int.test.ts apps/api/src/modules/chat/access.int.test.ts \
  apps/api/src/modules/chat/threads.int.test.ts apps/api/src/modules/chat/message-edit.int.test.ts \
  apps/api/src/modules/chat/copy-message.int.test.ts
NODE_OPTIONS=--trace-deprecation pnpm exec vitest run --project integration --maxWorkers=1 --no-file-parallelism \
  apps/api/src/modules/agent-channel/records.int.test.ts apps/api/src/modules/agent-channel/tool-approvals-race.int.test.ts \
  delg-mandate-edit.int.test.ts delg-mandate-configure.int.test.ts packages/db/src/delg-upgrade.int.test.ts
NODE_OPTIONS=--trace-deprecation pnpm exec vitest run --project integration --maxWorkers=1 --no-file-parallelism \
  apps/api/src/modules/work-session/viewer-fields.int.test.ts apps/api/src/modules/work-session/browser-grant.int.test.ts \
  apps/api/src/modules/work-session/list-perf.int.test.ts apps/api/src/modules/messaging/whatsapp-send.int.test.ts \
  apps/api/src/modules/messaging/settlement.int.test.ts
pnpm exec vitest run --project integration --maxWorkers=1 --no-file-parallelism \
  apps/api/src/testing.int.test.ts index-lock-order.int.test.ts activity-task-order.int.test.ts
pnpm exec vitest run --project web --maxWorkers=1 chat-reaction-rollback.test.ts permission-replay.test.ts approval-replay.test.ts
pnpm exec vitest run --project unit --maxWorkers=1 review-choice-labels.test.ts external-pricing.test.ts pulse-bound.test.ts
pnpm exec vitest run --project web --maxWorkers=1 delg-learning.test.tsx delg-sharing-review.test.tsx
pnpm exec vitest run --project web --maxWorkers=1 channel-access-check.test.ts channel-membership.test.ts chat-access-loss.test.ts chat-reaction-order.test.ts
```
