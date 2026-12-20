---
phase: "10"
slug: "worksession-core"
status: draft
nyquist_compliant: false
wave_0_complete: false
created: "2026-12-14"
---

# Phase 10 — Validation strategy

[Research and test inventory](10-RESEARCH.md#validation-architecture) describe the baseline. This map records obligations before implementation. All new checks remain pending.

## Test Infrastructure

Use the Node version in `.nvmrc` and the workspace pnpm pin. Select unit, web and integration projects through [Vitest](../../../vitest.config.ts). Run database suites against a disposable PostgreSQL and Redis project, with one worker and synthetic organizations. Confirm engine, available disk, ports, runner profile and source revision before starting a browser or native check. Preserve existing isolation and the shared machine lock.

## Sampling Rate

Run a failing focused assertion before its change, then that selection and the affected callers after the change. Aim for a 30-second unit feedback cycle and record actual timings separately from queue and startup. At each wave boundary exercise both sides of any changed contract and combine the affected regression groups, including new test files. Run `pnpm verify` on the exact combined sources before committing or marking verification complete.

## Per-Task Verification Map

The [regression commands](10-RESEARCH.md#test-framework) define U for contracts, S for session lifecycle, A for access, Q for queue and dispatch, R for realtime delivery and H for history. Run these alongside the new assertions listed by each plan.

| Requirement | Group | Required observation |
| --- | --- | --- |
| WZ-01 | S | Draft through terminal, illegal transitions, repeated state, late approval after archive and one completion effect. |
| WZ-03 | A | All four templates × fifteen actions, no assignment, revoked grant, retained MCP, changed principal and private denial. Assert 404 parity outside the audience. |
| WZ-04 | S | Paired origin distinct from execution host, forged origin, web, proposal, sponsor, attachment, editor, duplicate request and complete ID-only audit chain. |
| WZ-05 | S + Q | Two simultaneous edits of one version, edit versus dispatch, stale reorder, concurrent priority/run-next, disconnect and retry. One canonical order after reload. |
| WZ-06 | Q | Legacy refusal, authorized head fallback, both join orders, no join, approval pending and interrupt racing finish. Hold acknowledgement until after completion. |
| WZ-08 | S + Q | Two deciders, viewer, tool denial, sole approver, timeout versus approve, restart, forged positive echo. One effect and audit or zero effects. |
| WZ-09 | S + R | Reconnect before final and at checkpoint boundaries. Require identical transcript after duplicate, truncated and reordered frames. Assert no persisted high-volume output. |
| WZ-10 | U + S + A | Withhold diff from otherwise readable session. Revoke during device wait and replay. No patch, stat, paths or stale cache. Check both commits, non-Git and containment. |
| WZ-11 | R | Two tabs, five activity states, TTL, lost connection and removal during reauthorization. No ghost controller or leaked identity. |
| WZ-12 | A + R | All six follow events, simultaneous follow/unfollow, duplicate delivery, muted/digest behavior and lost access. No extra decision right. |
| WZ-13 | S + R | Compare sleep, application restart, retained inventory, daemon loss, revoked device and private folder. Preserve initial offline time and exactly one safe resumption. |
| WZ-14 | S + A | Broad sharing alone cannot launch. Exercise scope mismatch, owner acceptance, duplicate accept versus revoke, reject and stale hydrated command. Count all effects. |
| WZ-15 | H | Two sweepers versus reopen or rename, changed policy, failed versus completed, manual settle, scratch and conversion. One eligible archive, no file deletion. |
| WZ-16 | A + R + H | Authorized keyword and transcript pages past the detail window. Revoke between pages, test foreign IDs, edited prompts, stale snippets and global exclusion. |

### Task coverage

Run each plan's exact check before recording the result. A pending platform check keeps its qualification open.

| Task | Wave | Controls | Observable result | Check | Status |
| --- | --- | --- | --- | --- | --- |
| [10-01-01](10-01-PLAN.md) | 1 | S, Q, R | Send a teammate’s prompt only after the first turn and command settle | Automated | Local checks only |
| [10-01-02](10-01-PLAN.md) | 1 | S, Q, R | Reconnect without turning missing evidence into permission to execute | Automated | Local checks only |
| [10-01-03](10-01-PLAN.md) | 1 | S, Q, R | Prepare bounded grants for existing command fixtures | Automated | Local checks only |
| [10-02-01](10-02-PLAN.md) | 2 | S, A, H | Upgrade a shared project while preserving private launch intent | Automated | Local pass |
| [10-02-02](10-02-PLAN.md) | 2 | S, A, H | Request a remote project with a private first instruction | Automated | Local pass |
| [10-02-03](10-02-PLAN.md) | 2 | S, A, H | Let the host review or refuse and the requester withdraw | Automated | Local pass |
| [10-03-01](10-03-PLAN.md) | 3 | S, A, Q | Promote an accepted draft and deliver its first prompt | Automated | Local pass |
| [10-03-02](10-03-PLAN.md) | 3 | S, A, Q | Withdraw permission between acceptance and relay | Automated | Local pass |
| [10-04-01](10-04-PLAN.md) | 4 | S, Q, A | Authorize a project or team and revoke the exact grant | Automated | Local pass |
| [10-04-02](10-04-PLAN.md) | 4 | S, Q, A | Keep proposal and sponsored starts inside the same authorization | Automated | Local pass |
| [10-04-03](10-04-PLAN.md) | 4 | S, Q, A | Revalidate an admitted session on every reattachment | Automated | Local pass |
| [10-05-01](10-05-PLAN.md) | 5 | S, A | Track one request to acceptance without opening an empty session | Automated | Local pass |
| [10-05-02](10-05-PLAN.md) | 5 | S, A | Review the owner request and manage scoped grants in Devices | Automated | Local pass |
| [10-05-03](10-05-PLAN.md) | 5 | S, A | Carry admission and grant operations through the packaged workspace | Automated | Local pass |
| [10-06-01](10-06-PLAN.md) | 5 | A, H | Upgrade existing audiences with an optional, tenant-bound ceiling | Automated | Local pass |
| [10-06-02](10-06-PLAN.md) | 5 | A, H | Assign a Viewer and prove every resolver path agrees | Automated | Local pass |
| [10-06-03](10-06-PLAN.md) | 5 | A, H | Refresh grants on transfer and fan-out after a restriction | Automated | Local pass |
| [10-07-01](10-07-PLAN.md) | 6 | A, S | Issue exact grants and compare every ceiling | Automated | Local pass |
| [10-07-02](10-07-PLAN.md) | 6 | A, S | Report the requester’s denial after rollback | Automated | Local pass |
| [10-07-03](10-07-PLAN.md) | 6 | A, S | Explain the denial and invalidate stale rights | Automated | Local pass |
| [10-08-01](10-08-PLAN.md) | 7 | A, Q, S | Preserve authorized prompt callers before narrowing execution | Automated | Local pass |
| [10-08-02](10-08-PLAN.md) | 7 | A, Q, S | Distinguish immediate, queued and running actions | Automated | Local pass |
| [10-08-03](10-08-PLAN.md) | 7 | A, Q, S | Prevent revoked human and sponsored dispatch | Automated | Local pass |
| [10-09-01](10-09-PLAN.md) | 8 | A, Q, R | Verify one Collaborator download | Automated | Local pass |
| [10-09-02](10-09-PLAN.md) | 8 | A, Q, R | Guard agent requests and transfer return | Automated | Local pass |
| [10-09-03](10-09-PLAN.md) | 8 | A, Q, R | Protect prompt snapshots and historical frames | Automated | Local pass |
| [10-10-01](10-10-PLAN.md) | 8 | S, U, A | Verify a single request using a signed device peer | Automated | Local pass |
| [10-10-02](10-10-PLAN.md) | 8 | S, U, A | Bind the transport to the authenticated local daemon | Automated | Local pass |
| [10-10-03](10-10-PLAN.md) | 8 | S, U, A | Authenticate the actual packaged request before forwarding | Automated | Local pass |
| [10-11-01](10-11-PLAN.md) | 9 | S, Q, H | Retain old authors and queue positions through the rolling upgrade | Automated | Local pass |
| [10-11-02](10-11-PLAN.md) | 9 | S, Q, H | Submit an authenticated operation once across all entry points | Automated | Local pass |
| [10-11-03](10-11-PLAN.md) | 9 | S, Q, H | Attribute origin on the authenticated HTTP path and in audit | Automated | Local pass |
| [10-12-01](10-12-PLAN.md) | 10 | Q, S, A | Accept one edit before dispatch and reject stale changes | Automated | Local pass |
| [10-12-02](10-12-PLAN.md) | 10 | Q, S, A | Keep the next slot stable across priority changes and recovery | Automated | Local pass |
| [10-12-03](10-12-PLAN.md) | 10 | Q, S, A | Record every attempt and terminal outcome without content | Automated | Local pass |
| [10-13-01](10-13-PLAN.md) | 11 | Q, S | Steer one authorized message or place it first | Automated | Local pass |
| [10-13-02](10-13-PLAN.md) | 11 | Q, S | Interrupt the exact active turn and reserve a replacement instruction | Automated | Local pass |
| [10-13-03](10-13-PLAN.md) | 11 | Q, S | Confirm the adapter outcome and prevent a late join to a successor | Automated | Local pass |
| [10-14-01](10-14-PLAN.md) | 12 | Q, R, S | Submit commands through the shared hooks | Automated | Local pass |
| [10-14-02](10-14-PLAN.md) | 12 | Q, R, S | Apply the canonical order and current per-prompt rights | Automated | Local pass |
| [10-14-03](10-14-PLAN.md) | 12 | Q, R, S | Require revisions after upgrading the supported callers | Automated | Local pass |
| [10-15-01](10-15-PLAN.md) | 13 | S, A, Q | Decide a pending request under the exact tool grant | Automated | Local pass |
| [10-15-02](10-15-PLAN.md) | 13 | S, A, Q | Expire orphaned approvals and reject fabricated success | Automated | Local pass |
| [10-15-03](10-15-PLAN.md) | 13 | S, A, Q | Retire cached session allowances in both adapters | Automated | Local pass |
| [10-16-01](10-16-PLAN.md) | 14 | S, Q, R | Persist a valid session lifecycle and reject stale transitions | Automated | Local pass |
| [10-16-02](10-16-PLAN.md) | 14 | S, Q, R | Reconcile inventory before releasing parked work | Automated | Local pass |
| [10-16-03](10-16-PLAN.md) | 14 | S, Q, R | Keep offline evidence visible through reload | Automated and manual | Local pass |
| [10-17-01](10-17-PLAN.md) | 15 | U, S, A | Read a permitted diff and revoke access during the wait | Automated | Local pass |
| [10-17-02](10-17-PLAN.md) | 15 | U, S, A | Constrain paths and bytes at both ends | Automated | Local pass |
| [10-17-03](10-17-PLAN.md) | 15 | U, S, A | Clear changes on a retained-read downgrade | Automated | Local pass |
| [10-18-01](10-18-PLAN.md) | 16 | U, R, S | Persist the first recoverable assistant segment | Automated | Local pass |
| [10-18-02](10-18-PLAN.md) | 16 | U, R, S | Flush on time, size, interruption and final message | Automated | Local pass |
| [10-18-03](10-18-PLAN.md) | 16 | U, R, S | Load a coherent cutoff beyond the detail window | Automated | Local pass |
| [10-19-01](10-19-PLAN.md) | 17 | R, A, U | Stream one authenticated command without writing its output | Automated | Local pass |
| [10-19-02](10-19-PLAN.md) | 17 | R, A, U | Map each runtime to bounded, sanitized terminal evidence | Automated | Local pass |
| [10-19-03](10-19-PLAN.md) | 17 | R, A, U | Remove old sensitive output from every historical projection | Automated | Local pass |
| [10-20-01](10-20-PLAN.md) | 18 | R, S | Reconstruct an interrupted or finalized answer across a gap | Automated | Local pass |
| [10-20-02](10-20-PLAN.md) | 18 | R, S | Observe both controllers through a real network break | Automated | Local pass |
| [10-21-01](10-21-PLAN.md) | 18 | A, R, H | Upgrade a member’s existing notice preferences without subscribing them | Automated | Local pass |
| [10-21-02](10-21-PLAN.md) | 18 | A, R, H | Verify the closed notice catalog on fresh and upgraded installations | Automated | Local pass |
| [10-21-03](10-21-PLAN.md) | 18 | A, R, H | Toggle a private follow through web and packaged clients | Automated | Local pass |
| [10-22-01](10-22-PLAN.md) | 19 | R, A | Deliver approval waiting and prompt completion to a Viewer | Automated | Local pass |
| [10-22-02](10-22-PLAN.md) | 19 | R, A | Produce task, host and structured mention updates | Automated | Local pass |
| [10-22-03](10-22-PLAN.md) | 19 | R, A | Recheck subscription and source when a delayed notice opens | Automated | Local pass |
| [10-23-01](10-23-PLAN.md) | 20 | R, A | Observe one active controller and one eligible typist | Automated | Local pass |
| [10-23-02](10-23-PLAN.md) | 20 | R, A | Collapse multiple connections and expire departed members | Automated | Local pass |
| [10-23-03](10-23-PLAN.md) | 20 | R, A | Expose all five states in the current shared header | Automated | Local pass |
| [10-24-01](10-24-PLAN.md) | 20 | A, R, H | Find canonical text across current and archived sessions | Automated | Local pass |
| [10-24-02](10-24-PLAN.md) | 20 | A, R, H | Page older event records and invalidate a stale hit | Automated | Local pass |
| [10-24-03](10-24-PLAN.md) | 20 | A, R, H | Open the matching event from existing History | Automated | Local pass |
| [10-25-01](10-25-PLAN.md) | 21 | H, S, A | Retain legacy and settled sessions through a policy upgrade | Automated | Local pass |
| [10-25-02](10-25-PLAN.md) | 21 | H, S, A | Set, disable and audit the completion interval | Automated | Local pass |
| [10-25-03](10-25-PLAN.md) | 21 | H, S, A | Run one scheduled archive amid competing user actions | Automated | Local pass |
| [10-26-01](10-26-PLAN.md) | 22 | U, S, A, Q, R, H | Audit legacy reads and already migrated authorized fixture clients | Automated | Local pass |
| [10-26-02](10-26-PLAN.md) | 22 | U, S, A, Q, R, H | Prove the entire migration sequence on two populated tenants | Automated | Local pass |
| [10-26-03](10-26-PLAN.md) | 22 | U, S, A, Q, R, H | Check route coverage, controller intersections and privacy canaries | Automated | Local pass |
| [10-27-01](10-27-PLAN.md) | 23 | U, S, A, Q, R, H | Complete the user story on a signed host with two controllers | Automated | Local pass |
| [10-27-02](10-27-PLAN.md) | 23 | U, S, A, Q, R, H | Qualify the combined client and record its downstream contracts | Automated and manual | Local pass |

## Wave 0 Requirements

- [ ] Share the signed-device harness with phases 8 and 9. Exercise host, requester, observer, denied reader, former participant, sponsor and foreign tenant. Establish a successful operation before each loss of authority.
- [ ] Pause dispatch, claim, event append, publish, replay and archive separately. Test both orders with two clients and independent connections. Verify durable rows, actor attribution, command count, visibility and audit results.
- [ ] Upgrade an existing workspace containing queued prompts, approvals, private sources and obsolete frames. Include both adapters and compare the original transcript before and after migration.
- [ ] Recheck the existing WZ-02 and WZ-07 single-host and single-executor guarantees in every slice, including completion before acknowledgment.

### 10-01 serialized execution and recovery

The two-replica sequence passed twice. The broader run identified a second
test host still using the retired pairing fixture. After switching that host
to signed enrollment, all 201 checks passed across 18 integration files.
The owner, queue and viewer checks remained in force. The three affected
projects passed typechecking. The merged candidate is `0387a3caafc7d2d58c4b1bc33083afc576b017470bfae21cba2f8b1a25df58c6`.

### 10-02 Host approval and private work requests

The upgrade and fresh schema retained one migration tip. The frozen source
passed 82 HTTP tests, 339 unit tests, 52 migration and schema checks and a
247-case runtime repeat. The earlier tenant run passed 51 tests. Two sets
of startup skips in the adjacent checks passed all 13 on repeat. A matching
grant now requires the owner to retain current device access. Approval of
pending work, the user interface and regression across other callers remain
separate. The combined source is `44ce0e5cf9c2d3017c014690794b5ebd2d53f124f7032d81378d41b8f9dcab64`.

### 10-03 Initial delivery and later prompts

The final revision passed all 212 session and dispatch cases, 103 database
checks and 809 unit checks across 24 files. The wider run had exposed a
later human prompt being refused after the original sponsor lost access.
The current prompt now uses its own author. A command sent without an
acknowledgement stays pending until a real receipt resolves its outcome.
The owner approval tests and native desktop acceptance remain separate.
The combined source is `64c4c488237608153356b220374100870da434ba785652cdf975e82f9f26efef`.

### 10-04 Host permission at delivery and resume

The final revision passed 403 database cases in 22 files and 852 unit
checks in eight files. Both scripted adapters resumed an existing session
after conversion of its temporary folder. The recorded conversion applies
only to that session. A fresh start needs its own authorization. The
supervised startup test passed on the frozen run after an earlier isolated
failure of unknown cause. The combined source is `b808d2a85d9806ea98ba001ef82c2091859102cb25b777c2ea976a0bcbe360fc`.
Independent browser checks and the full repository check are tracked separately.

### 10-05 Visible owner consent

The final selection passed 782 checks across 23 files. The second
browser run passed setup and both viewport cases with 331 assertions
and no retries. It opened the original authorized session after an
explicit decision from another tab. The requester separately declined
the scripted runtime write and observed the session return to idle.
The earlier expectation of idle before this decision failed on both
viewports. The synthetic browser run used the web changes on the
10-04 candidate. The integrated source is `3c855b73b18d1b332d5070396b09143287ec67360770c69e3a0c0a09c996d1ce`. Packaged
desktop acceptance and repository verification are tracked separately.

### 10-06 Private changes to participant access

The integrated source `5d09c8bdd980325a795f2e45831cddb1ccc8d6c98c3060155ab2f0f22951f190` preserves the final
10-04 conversion check and the 10-06 participant rules in a single
database update. The four history suites passed all 31 cases on that
source, including Claude Code and Codex resuming the converted session
and the additional case for another session. This resolves the two
timeouts on the earlier parent recorded in [10-06](10-06-SUMMARY.md).

All 75 checks in the separate five-file run passed. Across 5,000 sessions
the authorized member saw the expected 50, with a 360 ms median against
a 3,000 ms limit. The admin median was 1,274 ms against 5,000 ms.
The check for 2,000 live sessions observed policy delivery within 22.738 s
against a 200 s limit. The same run covered tenant isolation, participant
changes, ordered relay and the workspace tool audience.

Separate integration runs on the adjacent sources passed 93 and 10 cases.
They covered the device error type shared with the local folder reader,
the loopback workspace and the receipt for an issued prompt across a
disconnect. These focused runs do not certify the full repository.

### Work Zone browser checks with desktop and service fixtures

The [owner consent change](10-05-SUMMARY.md) also affects earlier Work
Zone scenarios. Eight local executions produced 55 distinct passing
application cases and 2,996 assertions, excluding setup. They covered
project settings, visibility at creation and afterwards, both sidebar
lists, settling and assignment. Two viewport exclusions had a passing
counterpart. A mobile run hit the existing rate limit after the desktop
case passed. A separate mobile execution passed on a fresh fixture.
The sidebar review followed the same keyboard case from line 632 to
634 after a source edit. The first report rejected the earlier line.
A separate check matched the exact test and its desktop counterpart.

The first desktop fixture paired but could not start the local runtime.
A disposable local lifecycle test reproduced it. The fixture now runs
the same installation migration as the desktop before pairing. It uses
an in-memory test store. The launch test and both browser projects passed.
The sources were checked in separate runs before integration into
`efd5c4b545a9fd660a93393d718fe6e3c87b8f44e5cc0fc6b4b099659c732cdd`. No installed desktop or system keychain is
qualified by this browser evidence.


### Participant changes while a prompt is pending

The final template check kept all 17 existing cases and compared the 60
participant decisions. The focused database selection passed 31 checks
and its repeat with Work Zone passed 56. The daemon passed 247 checks.
The updated web selection passed 117 cases, including delayed reads,
closed sessions and a viewer-neutral update. The counts overlap.

Two fresh builds each passed the setup and both layouts with 125 assertions
and zero retries. The final run matched all 7,005 files on
`67eeaa264dd8ca41db3a81d241c74aebf28940ed43fbc5c80a5aa54798050743`.
A real submission was held until the manager reduced the participant's
rights. The server refused it. Both requester tabs kept the draft, Send
remained disabled and the other person saw no private notice. Reinstating
the grant restored Send. Removing read access then closed both views.
The second run took 27.790 seconds. The fixture used a local device and
two synthetic accounts.


### Work Zone navigation and session regressions

Eight isolated runs shared one web build (`ee4972a2875929a7ab1e306430a1c3b663c3ad3d9ba970e078f6172ae17638df`) on source `c55f65757e30a274d30107982ae6d5a5faba09abe3ac419f4937a189db3d2d6c`. All 37 applicable desktop and phone cases passed across eleven specs with 2,232 application assertions. The desktop exclusion for the mobile drawer has a passing phone counterpart. The runs covered checked-out folders, visibility markers, titles, image prompts, timeline, layout, slash commands, policy, controls and start modes. Each completed its own setup and teardown. Screenshots and traces stayed off.

Previously, independent live sessions in the fixtures competed for the same working tree. The tests now use separate working trees while exercising the same product controls. Two initial combined runs reached the device pairing rate limits. Separate isolated groups preserved the limits. A mobile notification also obscured the navigation trigger. The header now accounts for the toast area and the test checks the actual hit target before reopening. The component group passed 87 tests. Web and E2E type checks passed.

A separate earlier build (`efd5c4b545a9fd660a93393d718fe6e3c87b8f44e5cc0fc6b4b099659c732cdd`) passed 21 cases and 813 application assertions for projects and sidebar actions, with the desktop-only keyboard case exercised on desktop. These counts exclude setup and do not qualify the later command-dispatch changes.


### Wave 8 prerequisites · 10-08

The 24-source Work Zone controller and queue update is sealed as `1ce74ac7cd32739c91ca5540f312bb881ae81fab24acada3d39ec640411f27e3`. The first two database selections passed 125 and 133 cases. The subsequent access checks exposed two fixtures or decision ordering errors. The corrected selection passed all 139 cases, including explicit queue grants and prompt refusal before queueing. The unit selection passed 810 cases. The combined database check passed 160 tests with the same SQL, including upgrades and tenant inventory. Another 160 caller checks passed on the earlier input. The two title fixtures now request queue permission only for their own concurrent turns. All 14 title cases and the 62 focused unit checks passed.

A prior complete verification attempt reported seven failures and 16 affected files. Those files were checked in focused reruns. The broader verification and browser acceptance are tracked independently.


### Grant and launch regression checks after 10-08

On 16 December the six targeted PostgreSQL files passed all 114 cases after their fixtures had reproduced 32 failures. Autonomous turns need the agent’s view and prompt permissions. The remote digest case needs the host’s project permission. The memory fixture needs the queue right while a completed session restarts. The tests issue the specific grants and still check the other member’s view, the undisclosed session, the unlinked project and the billing results. API and E2E typechecks and the targeted Biome checks passed. The combined input digest was `dcd601cfba8b7372286e35e1a5be8949ac2d7dfa1ad6fa5b466a3c84cc1e57c4`. The full run started against the earlier source and remains a separate result.

Two browser builds verified the shared server path over both widths. A request carrying files waited for an independent owner decision, kept the reviewed draft, and sent one prompt after the requester confirmed. The keyboard path also waited for the owner. An agent proposal exercised the real host consent refusal before owner permission and a successful retry. The first run passed seven application cases and 833 application assertions. The second passed 14 and 644. The three viewport exclusions each had a passing counterpart. Sources were `21b621cda7cf96f23c2da92e0bd96dbd650c317b01b7f2a9a670519d10c304c9` and `05909888e3eb0532dd704894301ce4602f57903774cb833015a536c931abbf47`.

The separate phone diagnosis passed all four cases and 390 application assertions without retries. It observed the same model surface before the selection and used the original timeout. Two earlier first-open waits had failed on different cases. This observation alone does not establish their cause.


### 10-10 Desktop prompt origin

The main process binds a prompt submission to its caller. A retry keeps its operation ID and requests fresh proof. The daemon checks the live connection before confirming the origin. Paired and unpaired requests retain their distinct handling. The desktop and daemon fixtures exercise real dispatch code. Verification on an installed package remains separate. Plan 10-11 owns the durable record.

The final selection passed 110 PostgreSQL and Redis checks and 569 unit tests with no skips. All five TypeScript checks passed. Biome checked 21 files with 13 informational messages. The reviewed file digest was `b2b12c3fc87e32f0ba96f7b1a00f33fb0f6e90c03a16b5f2f5cc0f2cfa27cc92`. The combined input after this change was `48d52134ca02e71b956efacf9867fe832662478ca613ca8d0333a9fc8b910ae2`. Plan 10-09 is a sibling in the same wave and has a separate file set.

The checkout regression originally failed three of six cases when submitting later turns. Both authors now receive explicit queue permission in the two affected scenarios. With that fixture all six cases passed, including reattachment, withdrawal while offline and resumption with an outstanding decision. The original device access checks remain in force.


### Session proposals, memory and shared devices

Four isolated runs on source `86df8a035a74c72b5fa6bd5ef0f04e5055db3ba59ccb9c4e07f2f9bf78bd4c7a` exercised both desktop and phone. All 30 application cases passed with 1,144 application assertions, four separate setups and no retries or skips. This covers 18 proposal cases, eight memory cases, two device opt-in cases and two shared-device cases.

One earlier combined run reached the normal pairing limit on the last phone setup. The same two device suites passed against separate clean projects with the same build and the original limit. These results predate the later file and origin changes.


### Assignment and personal repositories under the new grants

The combined run exposed two queue denials and an outstanding host review in the earlier tests.
Grant only the named author the queue action. Have the host owner approve only the
intended project and Claude Code at Default for the personal repository check.
The two PostgreSQL files moved from 14/17 to 17/17 on the same source after those fixture
changes. The running turn finishes, the caps decrease between turns, the old owner's queued
work is cancelled on loss, and the shared host sees no personal skill. API types and scoped
Biome passed. The earlier full run and the targeted correction are separate results.



### 10-09 • Files and images in Work Zone

Each transfer checks the current person, session and file operation. Reading an attachment does not grant permission to send it back, request a file or download it. The first checks reproduced eight failures in the initial group and seven failures in the prompt group. The corrected tracer passed 18 cases twice. Both transfer runs passed 56, the compatibility group passed 67 and prompt delivery passed 34. The Work Zone group passed 97, the desktop group 52, the final web group 97 and the reducer group seven. The four adjacent selections passed 93, 54, 16 and 797 tests respectively. Counts describe executions and include overlap.

API, web and desktop type checks passed. Biome checked 31 files with 21 informational messages. Semgrep checked the same 31 without a diagnostic or finding. The source digest is `d214b99d0a305ece70525bb8388ac48e09a8726f7d5d15dfab1da8d079c68887`. The API composition and desktop transport test also include 10-10. The resulting source digest is `7950d1b596b87a3b3478b0fa10a16252d135e0c4c8c87c40a8d56378210311e9`.



#### Browser confirmation for 10-09

Desktop and phone both refused the original image upload because the people in the fixture had no file grants. The revised tests grant the sending and receiving actions independently and retain a read-only participant. The combined source `86210454f9cf98c57c3386f572609915142c29eaffef44602c861f8aa624a66f` passed 27 application cases on one web build. Work Zone for everyone passed seven, agent orchestration passed fourteen and images passed six. The receipt verifier counted 1,820 application assertions, three separate setup runs and three intentional viewport exclusions paired with passing cases on the other viewport. No retry was used.



### Turn recovery after reconnection

The running-author regression exposed an ordering problem. A turn could finish before the acknowledgement reached the server. Revoking the author's access correctly stopped redelivery, yet the outstanding command kept the queue blocked. On a negotiated signed connection the API now requests just the original acknowledgement by command, session and prompt IDs. The local runtime returns an existing result for a matching delivery. A replacement socket must ask for the result itself. Execution authority remains attached to the original delivery. Peers without that capability retain the earlier behavior.

The red cases covered both local adapters, the runtime and the API. The complete selections passed 309 unit checks and 63 PostgreSQL and Redis checks including eight checkout traces. The protocol, contracts, daemon and API type checks passed. The new receipt field is optional.

Assignment also exposed a pending skills bundle. A remotely assigned session waits for the host's consent. Once accepted the service recalculates the current audience and sends the pending bundle again. A refused prompt stays outside the queue, and new prompts wait for the device to confirm the bundle. The assignment case reproduced the missing configure message and passed in the 51-case admission, checkout, skills and reader group.

The device-grant, preferences, audience, settling and desktop-origin fixtures now use the actual host consent and named actions they need. The four corresponding selections passed 11, 29, 10 and 11 checks with their original refusal and effect assertions. These are focused checks against the contributing sources. The combined 16-file change is recorded in source digest `25577b9ae7ef527aed9006bd5c1758956bf85c5c1621f653a1ab3f58c5257422`.


### Work Zone browser check after queue recovery

The complete Work Zone journey passed in both desktop and phone layouts on source digest `25577b9ae7ef527aed9006bd5c1758956bf85c5c1621f653a1ab3f58c5257422`. The isolated run completed setup, both cases and teardown with 156 assertions and no skips. This checks the user journey against the same build as the new receipt handling. The interrupted delivery itself is covered by the runtime and database suites above.


### Explicit queue and host permissions in the regression suite

The first 22 affected integration files in the full check of revision `305d7d3a248d6c4145eea2fda6a807898547a58affc0552a59b8b08f38685902` passed all 272 tests after the fixes above and four additional fixture corrections. The final count includes each test once. Two nearby suites for signed reconnection and dispatch add 27 cases, for a total of 299 across 24 files. The groups ran with `pnpm exec vitest run --project integration --maxWorkers 1`, PostgreSQL and Redis. The review checked the result of every case and matched the test file digests to `9d5bb4675be925b9610794566a19f7c9200d2534b7d2771beb82c88c08a947d1`. These runs share the same application sources. Between groups only test inputs changed. They are focused evidence while the full verification of the earlier snapshot runs separately.

A parked device and a disconnected author still need explicit queue permission for a later prompt. The tests reproduced a 403, then used the actual permission route for each named writer. They still require the removed writer to lose access and only the permitted follow-up to run. The archive fixture also needs the owner's consent on each of two projects. With only one grant, the other returned 202. With both grants, a new session in the archived project still failed before any dispatch, while the unrelated folder remained usable. The owner, power and archive groups passed 11 and 13 checks with the API typecheck and Biome.


### Stopping work on a shared folder

Two cases in `apps/api/src/modules/local-folders/folder-stop.int.test.ts` failed during setup. The tests attempted to enqueue instructions during startup without granting queue access. Both returned 403. After granting the folder owner just `work_session.queue` through the normal administrator route, `pnpm exec vitest run --project integration --maxWorkers 1 apps/api/src/modules/local-folders/folder-stop.int.test.ts` passed all eight cases. They include approval expiry, cancellation of work awaiting delivery and rejection of late results. The API typecheck and Biome check passed on source `4368323dec6fed147ddf0ace0ff1afc4aa496f4062c52e6530c2f095f42a8653`. This is a fixture-only change.


### 10-11 · Durable prompt identity and queue attribution

A repeated operation returns the first decision for the same input. A changed payload is refused. A shared device still requires the owner's decision. The request keeps its original UUID spelling for comparison with the signed request. PostgreSQL's normalized identity distinguishes the operation. The runtime that carried out a prompt is recorded independently of the client that submitted it.

The 54-case upgrade and identity selection passed twice. The expanded isolation check passed 105, Work Zone passed 25, the concurrent admission selection passed 83 and the daemon checks passed 247. The retry regression first returned 409 for an unchanged uppercase key. The final identity, admission and origin selection passed 71 cases including the new regression, with another 810 unit and adapter checks. These groups overlap. API, contracts and database type checks passed, as did the focused lint.

The isolated adjacent selection passed 194 of 198. All four remaining cases were in the settlement fixture on the earlier base. Integration retained the host's permissions and the existing recheck on resume. The combined run passed 104 of 104 across nine files, including all ten settlement cases and the seven prompt identity cases. The 17-file input digest was `10fef638e96674a8eff5602c454bcd63360d308c7520dcc7f9011e1190397988`. The integrated source digest was `192bc5c1ac4cdb81b4d98bef6e8d79a6cb865e5496107a4392eeaaaa79c24709`. These local checks do not close the installed or release gates.



### Shared devices and session lists after reconnect

In an eight-case run, both shared-device cases passed but the phone session picker did not load its model list. A separate regression reproduced twelve device reads, 36 session reads and 36 folder reads for twelve replayed frames reaching three listeners. On the same stream the project index also made 36 reads. A single delivery per client and a bounded refresh now produce one read of each list in that test. Device and session data that may have become unreadable are discarded immediately. The replacement read is restricted to the original active cache entry.

The repeat passed eight cases plus setup with 690 assertions in total and no skips or retries. Both widths covered host consent, session rights, a shared device and a complete session. The observed peak number of GET requests in any one-second window fell from 133 to 13 for devices, 76 to 6 for sessions and 49 to 6 for work projects. These are local observations over the failed and successful runs. Timings are not release thresholds.

The ordinary project in the private folder test initially needed host review and returned 202. The fixture now authorizes only that ordinary project through its operator before checking immediate launch. The private project remains unavailable. The five-file folder run passed 17 of 17, including cleanup and transfer. The earlier cleanup failure did not recur in either the standalone or combined rerun. All 956 focused web tests and API, desktop, web and E2E type checks passed. This record uses integrated source `e90f0473a75fd578fe2a7c880f91b490b89d85022e49d9289cef469f52a64490` and browser receipt `1055f8d916de017f461ab5296d8f343a92c628d6350ee925a6649caeb876787e`.


### Linked projects and a busy folder

All 26 application cases passed without skips or retries on a single build, with five fresh setups. Six checks on both screens exercised project access, navigation, creation and loss of membership. Six more covered the project settings, team and folder assignments and whether a new session starts privately. Each viewport had its own disposable project so the setup could stay within the normal device review limit. The initial combined fixture hit HTTP 429. No limit or timeout changed.

The two-window checkout test now gives the sender the three named rights to view and share files and queue an instruction. A missing file permission originally prevented the upload. In both layouts the test dropped the response to cancellation, restored the draft, reconnected the runtime and settled a race between two windows. The new checkout received the PDF once and the original repository remained unchanged. Browser inputs use source `f2345696a2d63acd41e8d7016d698206e21fae6ca9a6d5cddf6415de8d2f86a6` and build ID file SHA-256 `61fd41bf863bbcaa391be4f18c22313a781609108882703e681714008da947fa`. Receipt identifiers are 101, 103, 104, 105 and 106. These checks use signed synthetic devices and local adapters.

### First message recovery after a lost response

The initial prompt after file transfer now uses a separate operation ID. If the POST outcome is unclear, the web client checks the same session and operation before reporting acceptance. It never resends the prompt to resolve uncertainty. Four new checks failed before the correction, then all 157 selected web tests and the web, desktop and E2E typechecks passed. Direct test callers also supply operation IDs.

With an actual response lost after the API accepted the prompt, the first browser run passed on desktop. On mobile the test observed an idle session before it could confirm prompt completion. The repeat reads the session state and exact prompt in one response within the original deadline. Both viewports checked one upload, one queued first message with its original attachment, a fresh checkout choice after reconnect, an obsolete choice refused, one winner across two tabs, one start and a separate working tree. Neither test retries the upload or the first message.

Run 108 passed both views and setup on the local adapter with 349 assertions and no skips. The input SHA-256 was `a4bfa14911d02ff7b413cd609580bf3f5c05c82c3aac804c28c087f542e9befb`, build ID file SHA-256 `fdb2371f504c44811056edd75d4251ed893819171a14153492c393ff9c30d401` and report SHA-256 `88fff85d5a95fcbf9e900d0762f97eb58d5ae1f8cc45e636e2e77b8e6feb5dce`. The earlier run with the incomplete wait remains recorded separately. The three mandate tests and the single memory proposal integration test also passed on a separate run after setup failures in the aggregate selection. The isolated results do not certify the full selection.

### Desktop queue handoff during suspend and restart

On a private development build of Electron 44.4.5 the first attempt returned 403 at step 131. The two test participants had device access but no individual permission to queue work offline. The fixture now checks both queue grants through the normal rule endpoint and supplies distinct operation IDs. With the device grant withdrawn, the member still cannot submit another prompt.

The desktop typecheck and one real Electron continuity case passed on input `b1b4db10843b6f8423a1a6e7ef29e1412136266e52b8f4b6fec02a6847b59fa2`, build `90b94e15b8afdc885f44abbb7496425de9a06ca310c30fc8300d6c08278219f8`. The new shell process recovered the same pending approval and diff base. The test checked queue order and execution after the member lost access. This run used the development package, a synthetic runtime and a test keychain. Installed release checks remain separate.


### 10-12 · Queue ordering and edits

The server publishes the next prompt, the priority order and the current queue revision. One queued item may take the next slot. A stale edit returns the current revision without changing the queue. A person can edit their own eligible message, and moving it or cancelling someone else's work requires the corresponding right. Changes to a draft keep the original prompt identity. Retries use the stored operation outcome. Account selection, assignment and reconnect respect the same order. Support for older callers remains until the client migration in 10-14.

The first regression reproduced one failure in 26 Work Zone tests and five in 14 version checks. Two full tracer runs passed 37/37 and 52 adjacent checks passed. The priority tests reproduced three failures, then all 54 passed. The audit tests first reproduced two failures. All 65 checks across eight integration files passed, followed by 297 additional checks across 19 files and 812 tests across seven unit and query files. Counts describe selections with overlap. The API, web and contracts typechecks passed. Biome reported eight informational suggestions. Input SHA-256 `590e72ca8a99fa680f8abb94b7003072e3b208b191f610e414e4e45e62b56333`. The shared verification still runs on an earlier source and does not cover this plan.


### Session visibility, ownership and navigation after queue ordering

Eight isolated runs on input `590e72ca8a99fa680f8abb94b7003072e3b208b191f610e414e4e45e62b56333` reused one verified production web build. The build identifier had SHA-256 `99b9ae8a3da38a7f34a7902d52793683b623e9cb9ec7895ceeb7046e2219ec8c`. The signed synthetic device and the real application handled all requests. Each group used the private reporter and a fresh setup. The new-session visibility projects ran separately to keep each fixture within the ordinary pairing limit.

| Playwright spec under `e2e/tests` | Desktop | Phone | Application assertions |
| --- | ---: | ---: | ---: |
| `work-zone-sidebar-attention.spec.ts` | 6 | 5 | 501 |
| `work-zone-new-session-visibility.spec.ts` | 1 | 1 | 349 |
| `work-zone-session-owners.spec.ts` | 5 | 5 | 537 |
| `work-zone-sidebar-actions.spec.ts` | 5 | 4 | 360 |
| `work-zone-session-settle.spec.ts` | 3 | 2 | 276 |
| `work-zone-visibility.spec.ts` | 2 | 3 | 424 |
| `work-zone-sidebar.spec.ts` | 5 | 5 | 385 |
| **Total** | **27** | **25** | **2,832** |

The 52 scenarios and eight setups passed on their first attempts in 618.702 seconds of total runner time. The assertions exclude setup. All three explicit viewport exclusions had a positive result on the appropriate device. Keyboard navigation and hover ran on desktop. The phone layout ran on mobile. The checks covered live narrowing and undo, owner actions, project membership, session settlement, counters and navigation after refresh. Each teardown succeeded. Steering and the later mandatory request fields require their own checks.


### 10-13 · Steering and interruption

The API checks the active prompt, attempt and queue revision together. A requested change joins the current turn only after the device confirms it. An eligible fallback can take one place at the front of the queue. A replacement instruction waits for the previous turn to finish. A lost acknowledgement keeps the replacement waiting for reconciliation. The privileged action must reach the API replica holding the device connection. After an uncertain result, reuse the same request and operation ID. A conflict needs fresh detail and a new decision.

The first steering checks reproduced two failures. Both tracer runs passed 30/30, followed by 26 Work Zone checks and 343 unit checks. Interruption tests first reproduced four failures. The corrected selection passed 8/8, with 77 additional live checks and 343 unit checks. The adapter and receipt work passed 36 integration checks, 428 adapter checks, eight complete unit files with 820 cases and 14 integration files with 179 cases. Two further tests reproduced a missing acknowledgement and an outstanding stop across capability changes. The final ten integration files passed 111/111. These selections overlap. API, contracts, desktop, web and local runtime typechecks passed. Biome checked all 20 inputs and reported 13 informational findings. Source SHA-256 `837abaa287c6809d009b99722da86e131e1ac4e1d7228b8f4544f6615081b748`. Client enforcement and browser replay follow in 10-14.



### Active turn after a model change

Changing the model for the next turn caused Stop on the current attempt to return `turn_changed`. It also caused the API to drop a valid usage receipt and a legacy usage total. The service now uses the original prompt's issued grant for Stop and settlement. It still checks the live interrupt permission and exact device, session, author, prompt and attempt. Receipts must name the issued model. Dispatch and new proxy requests retain their model checks.

The regression changed the next model while a prompt awaited approval. A stale attempt returned 409. The current one reached the device with the original prompt and attempt IDs. The same viewer could edit her own queued instruction and received 403 on another author's instruction. Both bodies were checked afterwards. The usage controls rejected a receipt naming the next model and recorded each original result once. The first selection passed 22 cases. The expanded run passed 127/127 across 16 files, including the 5,000-session audience test and proxy payer checks. The five permission guard tests passed after delivery began using the central read decision directly. Combined input SHA-256 `1b9862e0b9661b7b53d28ce2e18b9d231a428b7b8761e9012691ac92c9bb26d6`.

The earlier full `pnpm verify` on the 10-08 snapshot `305d7d3a248d6c4145eea2fda6a807898547a58affc0552a59b8b08f38685902` passed all four guards and 14 type tasks. Biome reported 34 warnings. Vitest recorded 25,337 passes, 91 failures and 15 skips, with 28 failing files. One folder cleanup run reported an object storage write error. Its separate repeat passed, and the cause of the first error remains unconfirmed. This run stays failed. A new complete check must use the integrated sources.

## Shared queue actions and late updates

The [client and server checks](10-14-SUMMARY.md) exercise distinct submissions, retries of one intent, target-bound steering and stale changes to a shared queue. Before enforcing the new request shape, the supported callers passed 110 cases. The final request group passed 143 cases and the desktop transport passed 59. Separate selections passed 347 web checks and groups Q (723) and U (94). These counts overlap.

The first desktop replay stopped when the next turn started and the Steer button stayed unavailable. A delayed read reproduced the loss of the active attempt when a later message arrived first. A second check caught the loss of earlier timeline entries. The completed read now restores the queue while retaining later events. A newer queue revision or a permissions change still requires up-to-date data.

The isolated replay passed setup and all four desktop and phone cases in 86.6 seconds, with 360 assertions and no skips. It exercised the queue, a held decision across reload, and both ways of steering. The test used the local runtime simulator. The browser inputs match the integrated application and specs. Receipt SHA-256 `662cb1a9aa61cbf9ca1b5e937e4eb9ab991f1561588963b2dbb75a9f60b8d086`.

## Combined regression follow-up

Of the 28 files that failed in the previous full run, 27 passed in the first combined repeat. The remaining file expected a text prompt without an attempt identifier. That failure left its shared session busy and the following image checks could not complete. The updated test matches the exact device target against the recorded attempt and checks the stored authority separately. The image and interruption files passed 17/17 together. A separate 153-case run passed 152 checks and found one old test that treated retries of the same request as different submissions. The corrected file passed 8/8 tests, including a 409 response to a missing operation ID with an unchanged queue, two independent submissions and ordered attachment replay. These selections do not replace the full run.

### Policy shutdown and human interruption

The full check on the 10-14 revision stopped at the Semgrep rule for runtime permission modes. One integration test repeated a protected mode name outside the shared contract. It now exercises all four reported modes from the contract and checks that each policy stop is independent of a person requesting an interruption. No production logic or scanner rules changed. The 63 checks in the four affected files passed, as did the API typecheck, Biome and the focused Semgrep 1.178.0 scan. The earlier stopped run has no full test result.

### One receipt for each directed message

The previous timeline fixture authenticated a developer without granting the three queue operations that it exercised. After granting Queue, Steer and Cancel to the fixture user, desktop passed. Mobile stopped on the transition to “Steer received”. A component test reproduced a receipt overtaking a queue read. The view now removes only the waiting mark for the matching prompt in that turn. The next pending message stays visible. All 118 affected web checks passed, together with web and E2E type checks and Biome on the three changed files.

| Local browser selection | Application cases | Assertions including one setup | Source SHA-256 |
| --- | ---: | ---: | --- |
| Policy, start mode and title | 14 | 578 | `a78f26ce819b79e72f887c3da910a4e6c91febf24be732fda3ff5f4f3d6ad0d9` |
| Layout and visibility marker | 4 | 432 | `ac8597135ae064bf70e324a91b21341f1772ae7b75fdb0fbef3364ed2b87da3c` |
| Timeline, controls and slash commands | 10 | 677 | `cd780758bd056c525b15fdabe325e1986e9565320c7039e56b815d81d6373fb6` |

The last row passed twice on separate projects with fresh data. Both runs used the same production build and produced the same numeric result digest. The count above includes each case once. Both viewports retained the waiting and received checks, a single mark, the completed answer, keyboard navigation and the folded activity history. The earlier aggregate exceeded the device limit. Smaller groups retained that limit and the original assertions.

### 10-15 · Session approvals and retirement

The [approval and retirement review](10-15-SUMMARY.md) covers expiry, revoked decisions, lost acknowledgments and reconnect. All 27 files matched the integrated source. The local checks passed for Work Zone and browser approvals (103), access and dispatch (132), web views (113), runtimes (726) and contracts, Git and jobs (139). The first simultaneous runtime run missed a supervised restart deadline. The same test passed alone and in the complete staggered runtime run with its original deadline. Historical clients still need a fresh inventory that confirms the former session has closed.

The integrated source digest is `1e33227dca02c9cbd6fbb3367f089de2c9dae57b36e6f17fae360354748283d2`. The repository-wide run that started before this plan covers a previous revision.

### 10-15 · Approval detail after a queued turn

The first desktop run reached the second request after reconnect but its banner lacked the expected file name. The phone run passed. A [reducer test](../../../apps/web/lib/use-live-session.test.ts) reproduced the lost update when an assistant message arrived after the server cut the participant’s detail read. The shared event carried the neutral request. The client discarded the authorized response because the stream cursor had advanced.

The [live session](../../../apps/web/lib/use-live-session.ts) now accepts just the outstanding approval details once. The response must cover the latest approval event and match the current queue revision. A newer decision, a change of audience or a pending queue read takes precedence. Newer messages and the cursor stay in place. The shared event still confers no decision rights.

The five web suites passed 199 checks. The web type check and scoped Biome check passed. On source `16473d03dd4122f85c79a0a656417b6ff5f05423686bf5fac38fb3fae8d2089f`, two independent OrbStack runs of [Work Zone](../../../e2e/tests/work-zone.spec.ts) passed on the same build. Each included setup, desktop and phone, with 164 assertions, no retries and no skips. Both checked the first file, queued another prompt, reloaded, approved one change and verified the second file before granting session approval.

### Converting a temporary folder

The [conversion journey](../../../e2e/tests/work-scratch.spec.ts) passed on the desktop and phone layouts with 323 assertions including setup, no retries and no skips. The synthetic service device created a private temporary folder. A second viewer could not read it. The owner saw the expiry notice and converted it into a project. The original session ID, file contents and new Git directory were present after conversion. The temporary location no longer existed.

This run used the same build and source as the preceding approval replay. It covers explicit conversion. Reconnecting to an interrupted session requires its own evidence.

### 10-16 · Work Zone after a host sleeps

The [lifecycle checks](10-16-SUMMARY.md) covered 28 transitions and 38 recovery cases. The S, Q and R groups passed 52, 89 and 16 cases. Two files combined the approval refresh with lifecycle ordering. The merged web selection passed 211 tests. An older detail read can update the current viewer’s fields without undoing a more recent disconnect or return.

The [desktop continuity test](../../../apps/desktop/e2e/desktop-continuity.e2e.ts) first failed when the API omitted the time of disconnection. After the timestamp landed, the desktop reproduced a second problem. The daemon denied the pending question during an orderly suspend. The server showed that denial only after wake. A separate regression caught an interrupted park that postponed denial until reconnect.

The [device link](../../../apps/local-runtime/src/device-link.ts) now distinguishes a negotiated sleep from a lost connection. Only the same live adapter can retain its unanswered question. The server must acknowledge the park and confirm the original request sequence on wake. Missing or older receipts, ordinary network loss and an interrupted park each cancel the callback. A new question while offline is denied immediately. Browser and folder decisions stay bound to their original connection. These checks do not grant permission or extend the original deadline.

Both [daemon](../../../apps/local-runtime/src/daemon.test.ts) and link suites passed all 301 checks. The local runtime and desktop type checks passed. Two fresh Electron development runs (67.4 and 67.7 seconds) on `6b34a2b3e1bc3e10cad5f50820856fa9c885c1ecda497735aab781de7937e0d0` verified both recording adapters. Each preserved the exact timestamp and order of two queued prompts through reload. Reopening the shell cleared the offline notice, kept the original checkout and pending question, rejected a withdrawn member’s prompt and ran the owner’s next prompt once.

The test requested suspension through the signed device link. Physical sleep, a release installation and a combined repository check at this revision remain unverified.

### 10-17 · Reviewing changes during a live session

The [working tree checks](10-17-SUMMARY.md) covered host path handling, byte limits, device replacement and viewer-specific results. The combined [daemon](../../../apps/local-runtime/src/daemon.ts) retained the preceding sleep and reconnect changes. The five runtime and contract suites passed 361 checks. The three additional denial, participant and folder suites passed 14 checks.

The first desktop run stopped at step 94 with HTTP 404. Four [checkout recovery tests](../../../apps/api/src/checkout-trace.int.test.ts) reproduced the same assumption about the owner's default access. Both fixtures now require the initial denial and grant only the owner permission to see the diff. The checkout tests also require denial for the other participant. All eight checks passed in 137.08 seconds. The [development desktop journey](../../../apps/desktop/e2e/desktop-continuity.e2e.ts) passed with both recording adapters in 61.81 seconds. Physical suspension, installed clients and live vendor runs require separate evidence.

The [session layout](../../../e2e/tests/work-zone-layout.spec.ts) on desktop and phone required the open patch, file names, branch and statistics to disappear on withdrawal while the session remained readable. A fresh grant restored both changed files before a third prompt and Stop. The [ordinary session](../../../e2e/tests/work-zone.spec.ts) and [bot orchestration](../../../e2e/tests/work-zone-bot-orchestration.spec.ts) also passed. The isolated OrbStack run took 262.9 seconds for 18 cases and setup, with 1,147 assertions and one paired layout exclusion in each project. The browser and development desktop receipts use source `9b02c3fdcb3419c74289d05712cc785073bdf6f718ecccdd66a2eca9109aab8b`. Only the checkout test changed for the combined source `af4d0152ab4ea462b7def3bc291b83be270b8b37286e01d0899689634cf82e0e`.

All four affected application type checks and Biome on the five additional fixture files passed. Keep the repository-wide verification tied to its exact source.

### 10-18 · Recover an unfinished answer

The [checkpoint run](10-18-SUMMARY.md) covers a signed peer, reconnect after a lost acknowledgement, interruption and a final answer that arrives during pagination. The test recovers a prefix older than the normal 1,500-event window. Byte offsets preserve a character split across two deltas. The Claude adapter waits for the complete streamed message before sealing multiple text blocks. A final-only peer keeps its existing format.

The integrated revision `478305c88844a07c850b0871f992140149069d3a769ebdaa5c4669db7719469a` contains the same 16 source hashes. The adapter and daemon group passed 776 tests. Ordered delivery passed 24 and the recovery, change visibility and viewer checks passed 40. These overlap the focused tests recorded in the summary.

The desktop and browser test projects typechecked. The eight checkout traces passed in 106.16 seconds. The Electron continuity case ran in 76.146 seconds on development build `10a119eae44495f8478436ea3b8e6c36afe7947ddc8c35cf15a8399f6bd9aa89`, with no installation. The browser reconstruction and two-controller network break are separate checks in [10-20](10-20-PLAN.md).

### 10-19 · Live command output and replay

The [adapter and delivery checks](10-19-SUMMARY.md) used recorded events and an isolated signed peer. The live reader received only permitted fragments. The historical views kept safe markers, ordering and the answer. The focused delivery run passed 22 cases. The timeline and history groups passed 11 and 35, the adapter rerun passed 509 and the daemon passed 267. Access passed 54 cases. Presence, batching and folder reconnect passed 13. Counts across runs overlap.

The combined source `8ad10d7a18294aaf05b9d6204ff0e445ee43bd67e24bdafb2c35b26ceed896e4` passed the 24 checkpoint, event provenance and diff cases and 88 web timeline and status checks. The extra startup group passed 51 of 52. Its test built a second module on the same realtime service and registration correctly failed. The [bound start test](../../../apps/api/src/modules/work-session/start.int.test.ts) now exercises the application’s existing module. The same 52 tests passed on `2332ee9c0e2f1a410c980eae88ac6b6f2e6d5b174f2cada4b8f77a2b572d0845`. Only this test changed. Duplicate registration still fails.

The [replay fixture](../../../apps/local-runtime/src/fake/fake-runtime.ts) produced one incomplete UTF-8 answer, advanced 1,501 events and released one final. The device cursor and reader cursor advanced by exactly 1,502 for the intervening events and second checkpoint. The pilot took 14.405 seconds for that window. The fixture uses inert markers because settings changes also publish a session refresh. The simulator passed 47 tests and its callers passed 43. The signed pilot used local services. The two-browser exercise belongs to [10-20](10-20-PLAN.md).

### 10-20 · Reconnect during an answer

The [replay tests](10-20-SUMMARY.md) use a signed local runtime and two real browser contexts. The first run lost both retries and failed to reconstruct the interrupted response on both layouts. After narrowing the check to the first submission, the browser still lost the second response. The client collected a failed mutation and cancelled a pending retry which reused its input. A focused test reproduced the cancellation. [The mutation listener](../../../apps/web/lib/workzone-queries.ts) now tracks the specific pending mutation. A sign-out or loss of access still cancels the affected work.

The first successful run passed both scenarios on both layouts plus setup in 141.11 seconds. A second combined build included the follow routes, terminal grant and three more reducer corrections. It passed all five cases in 118.73 seconds with retries disabled. The controllers converged after the missed events passed the 1,500-event history window. The same operation produced one receipt and one execution. An interrupted prefix survived reload. Removing a disconnected reader prevented delivery of missed output. Counts and coordinates were checked without publishing any messages or private captures.

The final replay selection passed 50 web checks, 31 realtime client checks and 240 web caller checks. The combined build also passed 92 desktop, transport and client cases, 20 database cases, 163 web cases and 30 session creation cases. These selections overlap. The separate account change check belongs to [11-01](../11-work-zone-ui/11-01-PLAN.md).

### 10-21 · Follow a session

The [follow implementation](10-21-SUMMARY.md) passed 235 database and upgrade checks, 258 unit checks, 100 web checks and 267 daemon checks in its local groups. The combined build above used the same 7,039 source and configuration files as `496058923073a9d959eba50c1659ab7b9d5a0d9a43fa8f5f49622978202ada49`. The desktop contract accepts both the checkpoint query and the two follow methods.

The adjacent database selection passed 100 of 101 cases. The temporary folder test sent a running state without a prompt. [The fixture](../../../apps/api/src/modules/work-session/scratch.int.test.ts) now starts a real test prompt, acknowledges dispatch, checks that conversion is busy, then finishes the prompt before retrying conversion. All nine cases in that file passed. The fixture is the only subsequent change on `298d984d26d62016e159f8afba0fc2c6e1479c503e251c22ae2fa7765ca402a8`. Production lifecycle checks are unchanged. Follow notice delivery is covered by [10-22](10-22-PLAN.md).

### Local verification through 10-14 and follow-up through 10-21

On 16 December the [full local run](../../research/AGENTES-INTEGRATION.md#combined-local-verification-on-16-december) on the earlier revision failed in two web cases. A creation check needed to distinguish the first prompt’s operation ID from the session’s operation ID. During a permission refresh, a partially cached session could have no prompt list. The active editor must keep the draft while its previous actions disappear. The new regression failed on the missing list and passed after [the refresh path](../../../apps/web/lib/workzone-queries.ts) treated it as an empty collection.

All 194 checks across the five affected web files passed on `55348e54f4cb5185341ec7461adf5d15c8e3d1470c2a6e1d639cd68a9a93a381`. The web typecheck and focused Biome checks passed. This revision adds only the refresh fallback and its test to the combined candidate above. A new full local run remains due at 10-27.

### 10-22 · Follow notifications on 16 December

The [six follow events](10-22-SUMMARY.md) were integrated with 18 matching source files. The frozen input contains 7,042 paths at `c6c282a7369eeaf70111bccfda258ebc279b5ca3f6fd66e42ab1179310dcf3d6`. Both the notice catalog and schema checks passed twice with the tracer. A reconnect in the test fixture left later cases waiting for a previous device. After reading the current peer, the five focused checks and all 56 follow, notice and digest cases passed. The final groups also passed 59 session checks, 54 access checks, 16 replay checks, 35 adjacent delivery checks and 52 parity checks. The 396 unit and 71 web checks passed together with the API and contract typechecks. These selections overlap. A synthetic sender handled local delivery. Physical phone delivery remains open.

A separate private-output check failed for the four new signed client suites. After including presence, history, continuity and access in both runner and worker selection, all 34 checks passed on `5e620b266b5f6a853adb51667b86382c04f6e1bd205d79fd4f2f2963dfcf9693`. The combined sources retain both files. Browser runs and the final local check remain separate.

### 10-23 · Work Zone presence on 16 December

The [presence changes](10-23-SUMMARY.md) cover 16 files in 7,043 inputs at `fe41062930e2818b8ae657f1620823e9f69f2a6cd87f1e4deb326399f95e4079`. The first live delivery checks passed twice with 30 cases each. A short test lease expired under load before the initial snapshot arrived. Both serialized runs passed 31 checks. The second run kept the simulated client active through the snapshot. Final selections passed 4 follow checks, 49 web checks, 109 realtime and client checks, 65 contract checks, 8 presence checks and 96 unit checks. Three repeated selections included 267 daemon and 26 Work Zone checks each. Counts overlap. API, web, contracts, realtime client and E2E typechecks passed.

The local signed-in browser run covered desktop and phone plus setup, with 389 assertions in 109.92 seconds on `41af572293df9246ffd2ed8ce4efa2c379f50ebaf5fc89abe90e392c986bd254`. Its receipt hash is `bc3ce5ef7c64836b44d5f3f6a4d6afffa6415da6d5a404d9a48f825a3f05a9c5`. Only the lease test fixture changed after that run. The combined gate remains separate.

### 10-24 · Finding a session and a line of history on 16 December

The [session history checks](10-24-SUMMARY.md) cover 15 files in 7,046 inputs at `7448af3492833f65eaff9762a19cc9f88555ba66cb6c661540eeb93edc8b24b6`. The nine tracer cases passed twice. The final selections passed 18 integration checks, 62 desktop checks, 186 web checks and the U, A, R and H controls with 96, 54, 16 and 31 checks respectively. All three repetitions of the daemon and serialization selections passed 267 and 26 cases each. These groups overlap. Five typechecks passed. The formatter reported 14 informational suggestions.

The initial browser check failed to find the history action on both widths. A later run reused a stale web build and is excluded. The local runner now verifies the web input digest before reuse. A fresh build passed desktop, phone and setup in 83.574 seconds with 270 assertions including selection and withdrawal. The receipt hash is `e06adaa4a2b95b8ff6a2534bda3940d1193b143b4a2af22c4c373823a57675d4`. The installed desktop remains a separate qualification.

### 10-25 · Archiving completed sessions on 16 December

The [archive policy and scan](10-25-SUMMARY.md) are disabled by default. The 20 sources were joined with the history route in 7,051 inputs at `b17eb00dcda56f11b69bf9d3174bbf45f4a67464466bea0b85b3575e8e660554`. Both orders of the route merge preserved each change. The first archived-session tests covered active, completed, reopened and blocked sessions. One page boundary held 52 equal timestamps and the first 50 sessions had pending decisions. Only the final two qualified.

Five PostgreSQL groups passed 58 schema, 56 policy and job, 45 archive and lifecycle, 52 session and 54 access checks on `308afd8084ff44240533ad310b49a5e49f1aa3a608f9f40a2bf8a9301b4bebd4`. The web typecheck caught an obsolete reset callback after the 55 component checks passed. With that one line corrected, all 55 passed again along with the four typechecks, the 406 unit cases and nine agent rename checks. The [summary](10-25-SUMMARY.md#deviations-from-plan) distinguishes direct queue processing from scheduled execution and lists remaining concurrency checks. The integrated migration proof and full local run remain separate.

### 10-26 · Compatible reads and upgrades on 16 December

The [session compatibility checks](10-26-SUMMARY.md) passed the three planned selections with 118, 62 and 39 cases. The 7,054 combined inputs have digest `1fc891d7bcaacfc426dea6855e31aeb0ef3b0a1bd0a109f4cfdf6eefcc41766d`. The two-tenant upgrade retained the twelve migration and snapshot hashes. The signed tests covered older reads, replay, stale writes and command counts. The observer found a decision on all 2,350 successful responses across all 49 route templates.

A separate downstream run exposed a server error on an administrator's audience edit. Two failing controls preceded the draft correction. The final 31 access, 78 compatibility and 267 daemon checks passed. Desktop and phone passed twice on the same downstream build. Those checks include 11-01. The combined gate belongs to 10-27.

### 10-27 · Signed host and controller recovery on 17 December

[Session continuity](10-27-SUMMARY.md) passed on 7,058 inputs with SHA-256 `9a7b90a72857e72919716d9e923f8c5e417e848d80572d9e29ea2f854d82cff3`. Six browser specs passed 16 cases and three setups with 2,242 assertions on the same production web build. One prior desktop request failed during a reload. The whole three-spec group passed on unchanged inputs in a new isolated project. PostgreSQL and Redis passed all 15 continuity and recovery tests. The related selection passed 245 cases. Physical sleep, wake and installed runtime observations remain separate.

Local `pnpm verify` completed with status zero. Lint, ownership, license, field and Semgrep checks passed, as did all 14 typecheck tasks. Vitest passed 25,718 tests with nine skips. See the summary for earlier findings, focused repeats and input boundaries.

## Manual-Only Verifications

Exercise host sleep, app restart and real operating-system wake on a qualified desktop with two authorized controllers. Record only operation counts, transition order and the observed result. The offline reconnect harness remains mandatory even where a physical sleep test is unavailable. Test real vendor accounts only in an authorized operator run.

## Validation Sign-Off

- [ ] Check every task against its acceptance criteria and prerequisites. Verify no three consecutive tasks lack automated feedback.
- [ ] Execute all required tests and record the source identity, timings, expected skips and any unresolved platform checks.
- [ ] Confirm no private text, credentials, signed requests, absolute device paths or unreviewed browser diagnostics entered shared artifacts.
- [ ] Audit the evidence before setting `wave_0_complete` or `nyquist_compliant`.

Approval remains pending.
