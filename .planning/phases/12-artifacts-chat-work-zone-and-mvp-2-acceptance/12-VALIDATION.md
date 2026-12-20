---
phase: "12"
slug: "artifacts-chat-work-zone-and-mvp-2-acceptance"
status: draft
nyquist_compliant: false
wave_0_complete: false
created: "2026-12-14"
---

# Phase 12 — Validation strategy

[Research and test inventory](12-RESEARCH.md#validation-architecture) describe the baseline. This map distinguishes local automation from the manual and release checks still due. See the [combined results](#combined-local-checks-on-17-december).

## Test Infrastructure

Use the Node version in `.nvmrc` and the workspace pnpm pin. Select unit, web and integration projects through [Vitest](../../../vitest.config.ts). Run database suites against a disposable PostgreSQL and Redis project, with one worker and synthetic organizations. Confirm engine, available disk, ports, runner profile and source revision before starting a browser or native check. Preserve existing isolation and the shared machine lock.

## Sampling Rate

Run a failing focused assertion before its change, then that selection and the affected callers after the change. Aim for a 30-second unit feedback cycle and record actual timings separately from queue and startup. At each wave boundary exercise both sides of any changed contract and combine the affected regression groups, including new test files. Run `pnpm verify` on the exact combined sources before committing or marking verification complete.

## Per-Task Verification Map

Refer to the [test groups](12-RESEARCH.md#validation-architecture) for contracts and local handling (U), storage (S), live access (R), launch (L), handoff (H), web (W), isolated journeys (E), desktop (D) and Compose (C).

| Requirement | Groups | Required observation |
| --- | --- | --- |
| ART-01 | U, S | A daemon publishes one verified, encrypted object and one server event. Reject link swaps, traversal, mutation, unauthorized device or tenant, stale policy, altered bytes and repeat completion. Check cleanup after an interrupted transfer. |
| ART-02 | S, R, W | Preview and download require their own live permissions. Exercise a Collaborator with and without an explicit grant. Check range requests, expiry, cross-reader replay, revocation and a new share against an old URL. Confirm the audit result on each path. |
| ART-03 | S, R, W | Enforce all three storage modes, including changes between reservation and completion. Verify role restrictions, retention after restart, simultaneous sweepers and preservation of unrelated data. |
| ART-04 | L, W, E | Launch from a channel, a thread and an AI chat. Exercise pending consent, offline and reassigned hosts, double submission and rollback. Require exactly one card in the right conversation and live checks on Open and Follow. |
| ART-05 | H, L, R, E | Compare the accepted summary and audience to the source that is still readable at dispatch. Remove access between review and confirmation and while consent waits. No excluded conversation, participant or authority enters the destination. |
| ART-06 | E, D, C | Complete PRD §108 A with the specified web approval and B through B5 in isolated Compose. Include a desktop build, an independent controller, real authorization and resource cleanup. Keep any unexercised platform qualifications open. |

### Task coverage

Run each plan's exact check before recording the result. A pending platform check keeps its qualification open.

| Task | Wave | Controls | Observable result | Check | Status |
| --- | --- | --- | --- | --- | --- |
| [12-01-01](12-01-PLAN.md) | 1 | U, S, R, W | Read back one encrypted object after a signed host PUT | Automated | Local pass |
| [12-01-02](12-01-PLAN.md) | 1 | U, S, R, W | Freeze and verify an independently protected candidate | Automated | Local pass |
| [12-02-01](12-02-PLAN.md) | 1 | U, S, R, W | Resolve one explicit publication request from a live Files selection | Automated | Local pass |
| [12-02-02](12-02-PLAN.md) | 1 | U, S, R, W | Reject unsupported or forged publication frames | Automated | Local pass |
| [12-03-01](12-03-PLAN.md) | 1 | L, W, E, H, R | Authorize one channel or exact thread as the requester | Automated | Local pass |
| [12-03-02](12-03-PLAN.md) | 1 | L, W, E, H, R | Build a roster and summary from permitted AI turns | Automated | Local pass |
| [12-04-01](12-04-PLAN.md) | 1 | E, D, C | Record a synthetic failure without its private payload | Automated | Local pass |
| [12-04-02](12-04-PLAN.md) | 1 | E, D, C | Preserve Compose completeness checks under private reporting | Automated | Local pass |
| [12-05-01](12-05-PLAN.md) | 2 | S, R, W, U | Upgrade an existing workspace with persistence off | Automated | Local pass |
| [12-05-02](12-05-PLAN.md) | 2 | S, R, W, U | Save and audit all modes through the policy endpoint | Automated | Local pass |
| [12-06-01](12-06-PLAN.md) | 2 | L, W, E, H, R | Preview one named destination against the real resolver | Automated | Local pass |
| [12-06-02](12-06-PLAN.md) | 2 | L, W, E, H, R | Carry intersected participant permissions and reviewed text | Automated | Local pass |
| [12-07-01](12-07-PLAN.md) | 2 | U, S, R, W | Prepare one host file through containment and a live policy check | Automated | Local pass |
| [12-07-02](12-07-PLAN.md) | 2 | U, S, R, W | Enforce content checks before any byte leaves | Automated | Local pass |
| [12-08-01](12-08-PLAN.md) | 2 | E, D, C | Admit one paired project on a disposable desktop | Automated | Local pass |
| [12-08-02](12-08-PLAN.md) | 2 | E, D, C | Recover a lost controller without duplicating the writer | Automated | Local pass |
| [12-09-01](12-09-PLAN.md) | 3 | U, S, R, W | Reject a duplicate operation through a populated schema upgrade | Automated | Local pass |
| [12-09-02](12-09-PLAN.md) | 3 | U, S, R, W | Reserve a single checked identity under competing requests | Automated | Local pass |
| [12-10-01](12-10-PLAN.md) | 3 | S, R, W | Round trip storage mode and retention through Settings | Automated | Local pass |
| [12-10-02](12-10-PLAN.md) | 3 | S, R, W | Handle a concurrent restriction or lost management access | Automated and manual | Local pass, manual pending |
| [12-11-01](12-11-PLAN.md) | 3 | U, S, R, W | Seal and reopen only an exact attempt’s key | Automated | Local pass |
| [12-11-02](12-11-PLAN.md) | 3 | U, S, R, W | Send one protected body from the actual host helper | Automated | Local pass |
| [12-12-01](12-12-PLAN.md) | 4 | L, W, E, H, R, D, C | Upgrade real bot cards alongside one private launch review | Automated | Local pass |
| [12-12-02](12-12-PLAN.md) | 4 | L, W, E, H, R, D, C | Consume one review bound to its original requester | Automated | Local pass |
| [12-13-01](12-13-PLAN.md) | 4 | U, S, R, W | Queue one deliberate share through the authenticated API | Automated | Local pass |
| [12-13-02](12-13-PLAN.md) | 4 | U, S, R, W | Refuse stale commands before hydration and final send | Automated | Local pass |
| [12-14-01](12-14-PLAN.md) | 5 | U, S, R, W | Claim a pending publication before hashing | Automated | Local pass |
| [12-14-02](12-14-PLAN.md) | 5 | U, S, R, W | Sign one manifest and preserve cleanup before PUT | Automated | Local pass |
| [12-21-01](12-21-PLAN.md) | 5 | L, W, E, H, R | Review one destination from a channel or thread | Automated | Local pass |
| [12-21-02](12-21-PLAN.md) | 5 | L, W, E, H, R | Review edited AI context and effective permissions | Automated | Local pass |
| [12-15-01](12-15-PLAN.md) | 6 | U, S, R, W | Verify the exact private copy on completion | Automated | Local pass |
| [12-15-02](12-15-PLAN.md) | 6 | U, S, R, W | Recover after copy, corruption or policy withdrawal | Automated | Local pass |
| [12-16-01](12-16-PLAN.md) | 6 | U, S, R, W | Drive one publication through the real daemon command handler | Automated | Local pass |
| [12-16-02](12-16-PLAN.md) | 6 | U, S, R, W | Reconcile missing acknowledgements without repeating uncertain effects | Automated | Local pass |
| [12-22-01](12-22-PLAN.md) | 6 | L, W, E, H, R, D, C | Write a correctly threaded source notice with an attributed initiator | Automated | Local pass |
| [12-22-02](12-22-PLAN.md) | 6 | L, W, E, H, R, D, C | Keep AI notices and card maintenance out of the prompt | Automated | Local pass |
| [12-17-01](12-17-PLAN.md) | 7 | U, S, R, W | Publish exactly once from a committed verified operation | Automated | Local pass |
| [12-17-02](12-17-PLAN.md) | 7 | U, S, R, W | Resolve crash windows and both revocation orders | Automated | Local pass |
| [12-23-01](12-23-PLAN.md) | 7 | L, W, E, H, R | Start the reviewed operation through the existing creator | Automated | Local pass |
| [12-23-02](12-23-PLAN.md) | 7 | L, W, E, H, R | Resume the requester after a separate host decision | Automated | Local pass |
| [12-18-01](12-18-PLAN.md) | 8 | U, S, R, W | Retire affected revisions when policy tightens | Automated | Local pass |
| [12-18-02](12-18-PLAN.md) | 8 | U, S, R, W | Sweep late PUTs and retry partial purges | Automated | Local pass |
| [12-24-01](12-24-PLAN.md) | 8 | L, W, E, H, R | Dispatch the reviewed text exactly once as untrusted context | Automated | Local pass |
| [12-24-02](12-24-PLAN.md) | 8 | L, W, E, H, R | Stop stale handoff before send or later audience expansion | Automated | Local pass |
| [12-19-01](12-19-PLAN.md) | 9 | S, R, W, U | List and revoke exact live shares | Automated | Local pass |
| [12-19-02](12-19-PLAN.md) | 9 | S, R, W, U | Bind a short-lived application link to one authenticated action | Automated | Local pass |
| [12-25-01](12-25-PLAN.md) | 9 | L, W, E, H, R | Refresh an authorized card through committed status changes | Automated | Local pass |
| [12-25-02](12-25-PLAN.md) | 9 | L, W, E, H, R | Reauthorize card actions under both live resources | Automated | Local pass |
| [12-20-01](12-20-PLAN.md) | 10 | S, R, W | Serve one authenticated original in bounded chunks | Automated | Local pass |
| [12-20-02](12-20-PLAN.md) | 10 | S, R, W | Provide a safe preview without the original | Automated | Local pass |
| [12-26-01](12-26-PLAN.md) | 10 | L, W, E, H, R | Launch from the channel menu and the active thread | Automated | Local pass |
| [12-26-02](12-26-PLAN.md) | 10 | L, W, E, H, R | Review AI text, people and rights and wait for consent | Automated and manual | Local pass, manual pending |
| [12-27-01](12-27-PLAN.md) | 11 | U, S, R, W | Choose one file and explicit recipients | Automated | Local pass |
| [12-27-02](12-27-PLAN.md) | 11 | U, S, R, W | Render a safe preview and independently checked download | Automated and manual | Local pass, manual pending |
| [12-28-01](12-28-PLAN.md) | 11 | L, W, E, H, R, D, C, S | Hydrate a launch card in channel, thread and AI history | Automated | Local pass |
| [12-28-02](12-28-PLAN.md) | 11 | L, W, E, H, R, D, C, S | Post an authorized result by stable destination ID | Automated | Local pass |
| [12-29-01](12-29-PLAN.md) | 12 | S, R, W, L, E, H, D, C | Open and follow a live user launch from every source | Automated | Local pass |
| [12-29-02](12-29-PLAN.md) | 12 | S, R, W, L, E, H, D, C | Post and display a result with independent permissions | Automated | Local pass |
| [12-29-03](12-29-PLAN.md) | 12 | S, R, W, L, E, H, D, C | Remove stale fields from all open card views | Automated | Local pass |
| [12-30-01](12-30-PLAN.md) | 12 | U, S, R, W, L, E, H, D, C | Allow verified launch operations on the bundled workspace | Automated | Local pass |
| [12-30-02](12-30-PLAN.md) | 12 | U, S, R, W, L, E, H, D, C | Protect previews and save a current authorized result | Automated | Local pass |
| [12-31-01](12-31-PLAN.md) | 13 | U, S, R, W, E, D, C | Share a confirmed file and compare both recipients | Automated | Local pass |
| [12-31-02](12-31-PLAN.md) | 13 | U, S, R, W, E, D, C | Invalidate a previously issued URL during real delivery | Automated and manual | Local pass, manual pending |
| [12-32-01](12-32-PLAN.md) | 13 | U, S, R, W, L, E, H, D, C | Open and follow the exact live source card | Automated | Local pass |
| [12-32-02](12-32-PLAN.md) | 13 | U, S, R, W, L, E, H, D, C | Confirm a consented AI handoff and reject stale approval | Automated and manual | Local pass, manual pending |
| [12-33-01](12-33-PLAN.md) | 14 | U, S, R, W, E, D, C | Queue Alex’s prompt during Víctor’s live desktop turn | Automated | Local pass |
| [12-33-02](12-33-PLAN.md) | 14 | U, S, R, W, E, D, C | Complete the same turn from web and post the checked result | Automated and manual | Local pass, manual pending |
| [12-34-01](12-34-PLAN.md) | 14 | U, S, R, W, L, E, H, D, C | Launch from the chat that already distinguished both authors | Automated | Local pass |
| [12-34-02](12-34-PLAN.md) | 14 | U, S, R, W, L, E, H, D, C | Check independent access, live progress and loss from the source | Automated and manual | Local pass, manual pending |
| [12-35-01](12-35-PLAN.md) | 15 | U, S, R, W, L, E, H, D, C | Fail the gate on missing evidence or the wrong desktop build | Automated | Local pass |
| [12-35-02](12-35-PLAN.md) | 15 | U, S, R, W, L, E, H, D, C | Exercise the full self-hosted stack and reject unsupported release claims | Automated and manual | Local pass, manual pending |
| [12-36-01](12-36-PLAN.md) | 16 | L, H, R, S | Redeem a collaborator's result from a reviewed channel or thread | Automated | [Local checks only](12-36-SUMMARY.md) |
| [12-36-02](12-36-PLAN.md) | 16 | U, S, R, C | Deliver and replay one private creation per authorized reader | Automated | [Local checks only](12-36-SUMMARY.md) |
| [12-37-01](12-37-PLAN.md) | 16 | D, C | Run the installed journeys through the Phase 9 observer | Automated | [Local checks only](12-37-SUMMARY.md) |
| [12-37-02](12-37-PLAN.md) | 16 | D, C | Separate the installed evidence inventory from the operator verdict | Automated and manual | [Local checks only](12-37-SUMMARY.md) |

## Wave 0 Requirements

- [ ] Prepare distinct organizations, senders, reviewers, devices and viewers with independently varied grants. Include a Collaborator with view access and a separate, precisely scoped download right. Include a second user with a similar display name.
- [ ] Build deterministic barriers before upload completion, at link redemption, during host reassignment and between a chat preview and the final launch. Count durable events, resulting objects, refusals and audit outcomes without collecting payloads.
- [ ] Extend the isolated delivery fixture for both PRD journeys. Keep profile, storage, credentials and evidence private, with explicit coverage for the web approval substitution and for the final AI chat handoff. Include an offline recovery and cleanup check.

## Combined local checks on 17 December

The initial 35 plans had summaries on 17 December. The combined Phase 12 input set contains 7,239 files with SHA-256 `4c69e8f37c417ebfdb4c573a223c41f6898ae5783a27640e7cdec28c199d6401`. The totals below count each selected test file once. Earlier focused checks used the same affected inputs, with separate runs after changes to a fixture or caller.

- All 66 integration files passed 763 tests, including the two-tenant inventory for the five new tables. The 25 unit files passed 841 tests and the 17 web files passed 459. The additional desktop and browser helper files passed 22 tests. The Compose and release scripts passed 106 Node checks.
- One production web build served four isolated groups with 15 desktop and 16 phone cases plus four setups. The [file and policy group](12-31-SUMMARY.md) passed again on the combined inputs in 286.156 seconds, including setup. The [launch and follow group](12-32-SUMMARY.md) used a fresh database to keep the administrator fixtures independent. The second run of a group does not add to the application count.
- The history, consent and permissions group passed six cases plus setup and 691 assertions in 143.012 seconds. In the first attempt, live revocation disabled the submitting tab before its request could reach the API. Holding delivery on that tab only let the second tab show the immediate loss and the server reject the pending action with HTTP 403 in both layouts. Losing read access then returned 404.
- The [complete Compose rehearsal](12-35-SUMMARY.md) passed again on the combined inputs. All 38 checks passed in 557.056 seconds. This includes the [desktop turn and web decision](12-33-SUMMARY.md), the [AI chat handoff](12-34-SUMMARY.md), Electron, backup, restore and cleanup. Both journeys ran at 1440 × 900 and 390 × 844. All four attempts to reuse a withdrawn download returned zero bytes. The two Electron publications were in distinct conversations.

The rehearsal used a bundled development desktop, a recording adapter, a synthetic model and isolated services on OrbStack. No signed installation, physical controller or live provider was exercised. ART-06 remains open. Run the [operator checks](../../../docs/workzone/artifact-acceptance.md) before release. The later personal-agent cache fix and repository-wide verification are tracked separately in the [integration record](../../research/AGENTES-INTEGRATION.md).

## Manual-Only Verifications

Verify the packaged desktop on supported platforms, two physical computers and the selected runtime using authorized fixtures. Confirm signing separately from launching. Inspect keyboard and screen-reader behavior, approved summary, attribution, follow state and the two final scenario outcomes. Record precisely which provider, build, host and reviewer conditions were actually exercised. A mock cannot establish a live provider or device result.

## Validation Sign-Off

- [ ] Check every task against its acceptance criteria and prerequisites. Verify no three consecutive tasks lack automated feedback.
- [ ] Execute all required tests and record the source identity, timings, expected skips and any unresolved platform checks.
- [ ] Confirm no private text, credentials, signed requests, absolute device paths or unreviewed browser diagnostics entered shared artifacts.
- [ ] Audit the evidence before setting `wave_0_complete` or `nyquist_compliant`.

Approval remains pending.
