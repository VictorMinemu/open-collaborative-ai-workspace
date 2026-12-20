---
phase: 10-worksession-core
verified: 2026-12-17T22:12:37Z
mode: mvp
status: human_needed
score: 7/8 must-haves verified
behavior_unverified: 0
overrides_applied: 0
decision_coverage:
  honored: 0
  total: 0
  not_honored: []
source_digest: d9597660040cc762543d62b18091f6018e18a09a8a720277bbe850d333755096
integration_gate: pending
human_verification:
  - test: "On a qualified desktop, queue with a teammate, sleep and wake the host, restart the app and reopen the same Work Zone from both controllers."
    expected: "The initial offline time survives refresh, the same session returns, waiting prompts retain their order, and each accepted turn has one outcome and one charge. No unconfirmed operation repeats."
    why_human: "Plans 10-16 and 10-27 require an actual OS power transition. A signed suspend request and development Electron restart simulate only part of that path."
---

# Phase 10 · WorkSession Core verification

## User Flow Coverage

As a project member, I want to queue a prompt with a teammate and reconnect to the same Work Zone, so that we can continue our session without losing work or executing a command twice.

| Step | Expected | Evidence | Status |
| --- | --- | --- | --- |
| Request a teammate’s host | The owner can decide privately before launch. | `work-zone-host-consent.spec.ts`, `admission.int.test.ts` and `start.ts:807–827` | VERIFIED |
| Queue and edit together | Both controllers see the same waiting order. A later draft survives a slow send. | `work-zone-continuity.spec.ts:468–553`, `work-zone-replay.spec.ts:188–224,306–329` | VERIFIED |
| Disconnect during an answer | Reopen at the committed prefix and see the next answer on the original page before reloading. | `work-zone-replay.spec.ts:227–333`, `use-live-session.ts:629–644` | VERIFIED |
| Continue and read the archive | The same session has three completed prompts, three commands and three matching charges across seven operations. Both readers reach the same history position. | `work-zone-continuity.spec.ts:438–465,567–606`, `continuity.int.test.ts:313,722–794` | VERIFIED |

The two-controller application flow passed with signed fixture hosts. **Full verification on the corrected source and physical sleep/wake are outstanding.** This is the initial report. There was no previous verification or override.

## Goal Achievement

### Observable Truths

The score groups the five roadmap criteria and the additional execution, upgrade and handoff obligations. The plan table below maps all 105 statements from 27 plans to these eight checks. The local status of criterion 5 covers simulated power transitions. The separate hardware check remains open.

| # | Truth | Status | Evidence |
| --- | --- | --- | --- |
| 1 | A private draft requires scoped host consent before provisioning. The server controls idle, running, approval, offline, completed, failed and archived states. | VERIFIED | Plans 02–05 and 16. Competing decisions, grant withdrawal and late lifecycle events have independent assertions. |
| 2 | Templates cap each action, refusals reach only the affected reader and audits identify the prompt, actor, origin, host, session, time, mode and status. | VERIFIED | 06–11. Four templates × fifteen actions, private denial, verified desktop origin, nullable legacy origin and replayed operation coverage. |
| 3 | Shared edits, cancellation, priority, ordering and run-next respect versions. Steer joins the intended turn or uses an authorized fallback. Interrupt targets the current attempt. | VERIFIED | 12–14. Conflicts leave running work unchanged and stale frames cannot undo newer revisions. |
| 4 | Approval authority, comment privacy, expiry, replayable checkpoints and restricted Git detail hold for each viewer. | VERIFIED | 15 and 17–20. Tests withhold a reply, change the reader’s rights and compare final, interrupted and replayed state. |
| 5 | Five activity states, independent following, restart recovery, offline time, rename, configurable archive and transcript search work together. | VERIFIED | 16 and 21–25. The presence test observes all five labels. The restart tests park unknown work and exercise authenticated reattachment. |
| 6 | A command receipt and the prior turn settle before the next author runs. Replaying a command or receipt never doubles work or usage. | VERIFIED | 01 and 27. The ledger check joins prompt, operation, command, audit and settled usage by attempt. See CR-02 and CR-03 below. |
| 7 | Upgrades preserve old reads and refuse unsupported writes without inventing consent, origin or completion. | VERIFIED | 02, 06, 11, 21, 25 and 26. Populated upgrade, second migration pass, route coverage and two-tenant controls. |
| 8 | The complete local gate passes on the exact corrected integration. | UNCERTAIN · WARNING | 10-27 task 2. The completed full run covered 7,058 earlier inputs. The 7,239-input run also predates the fixes. A full pass on the 7,243-input revision or its successor is outstanding. |

**Score** 7/8. No unexercised application transition, prohibition, override or later-phase deferral was identified.

### Required Artifacts and Key Link Verification

The GSD artifact queries passed 78/78 declarations across 45 distinct paths. Its link queries reported “Target not referenced in source” for all 27 path pairs. The table records manual verification through relative imports, injected handlers, persisted rows and wire contracts. API filenames default to `apps/api/src/modules/work-session/`. Test names omit their suffixes.

| Plan | Verified implementation and connection | Behavioral evidence |
| --- | --- | --- |
| 01 | `device/hub.ts:2321–2327` applies the session receipt in `service.ts:5024–5335`. The arbiter checks both turn and receipt. | `relay-order`, `workzone:394`, `slash` |
| 02 | `admission.ts:697` reserves the private request. `start.ts:825` returns the contracts draft through `routes.ts:656` before provisioning. | `admission`, `upgrade` |
| 03 | `routes.ts:802–807` accepts the revision. `start.ts:423–429` supplies the requester promotion callback to `admission.ts:1123`. | `admission-race` |
| 04 | `admission.ts:436,496,685` checks host scope at start and resume. `proposals.ts:403` uses the same admission path. | `host-grants`, `proposals`, `bot-start` |
| 05 | `new-session-dialog.tsx:467,936,1161` follows the pending request. Devices mounts owner controls at `devices-settings.tsx:464`. Desktop binds the request to its viewer. | `work-zone-host-consent`, `workspace-transport` |
| 06 | `participants.ts:32,98` reads session facts and persists a revision. `facts.ts:127–202` projects the ceiling on single and batch reads, including reassignment. | `participants`, `permission-templates` |
| 07 | `app.ts:528` calls `index.ts:457–522` after rollback. A private event reaches `workzone-queries.ts:1769` and invalidates affected rights. | `denials`, `work-zone-rights` |
| 08 | `service.ts:2577,2809,4252` checks the author, controller and admission again before relay. | `action-grains`, `dispatch-authority`, `bot-dispatch` |
| 09 | `index.ts:15,144` exports the file decision and attachment scope. `images.ts:100` checks it and `bot-files.ts:118` claims a single transfer. | `file-authority`, `work-session-files` |
| 10 | `workspace-transport.ts:926` confirms through desktop `index.ts:375`, `control-client.ts:83`, runtime `control-socket.ts:172` and `device-link.ts:225`. | `prompt-origin`, `control-socket` |
| 11 | `start.ts:1191,1220` records the operation and uses `prompt-identity.ts:39–78,255` for the audited identity. | `prompt-identity` |
| 12 | `routes.ts:1590` calls `queue-order.ts:270`. The same SQL order at line 128 feeds `service.ts:2823`. | `queue-version`, `queue-order` |
| 13 | `controller.ts:147–197` checks capability and next-slot authority. `steer.ts:211,256` targets the attempt and `service.ts:6472` records the confirmed join. | `steer`, `interrupt-order`, both adapter suites |
| 14 | `composer.tsx:393–442` preserves the submitted intent. `queue-panel.tsx:105–165` supplies the reviewed revisions and preserves conflicts. | `workzone-queries`, `queued-bubbles`, `work-zone-replay` |
| 15 | `routes.ts:1696–1708` checks APPROVE. `service.ts:1418–1504,6407` binds one decision to the pending action and validates the echo. | `approval-authority`, `event-provenance`, adapter retirement cases |
| 16 | `service.ts:1897–1945` calls `states.ts` and preserves the first offline time. `meta.tsx:216` renders it. | `lifecycle`, `power-resume`, `recovery` |
| 17 | `routes.ts:1724–1785` checks the device and reader on both sides of the wait. `service.ts:5543` compares the base. Runtime `git.ts:378` checks patch headers. | `diff-access`, `git` |
| 18 | Runtime `daemon.ts:2439` emits segments. The service commits offsets and `routes.ts:1002` reads the transcript at one cutoff. | `checkpoint`, `device-link` |
| 19 | Adapter chunks enter `service.ts:6012`. Its guard at line 650 and `realtime/gateway.ts:830,867` check each live recipient. Historical projection excludes output. | `terminal`, `mapper` |
| 20 | `realtime.tsx:525` passes the resync callback to the snapshot consumer. `client.ts:522–532` binds it to the original subscriber. | `client:83`, `work-zone-replay:227,335` |
| 21 | `use-work-live.ts:52` validates the typed follow response. `routes.ts:1070,1183,1242` reads and changes one viewer’s subscription. | `follow`, `notices-schema` |
| 22 | `follow-notices.ts:17–19,117,173` checks six sources and current recipients. `lib/notices.ts:167` writes the private notice. | `follow-notices` |
| 23 | `realtime/gateway.ts:309–344` validates activity. Redis expiry is 45 seconds in `presence.ts:56`. The session header displays the current roster. | `realtime-presence`, `work-zone-presence:136–187` |
| 24 | `history.ts:327–330` rereads the authorized page from `transcript.ts:356` before returning the match. | `history`, `work-zone-history` |
| 25 | `index.ts:548` registers `auto-archive.ts:31–60`. It locks and rechecks the policy row written by `policy.ts:253`, completion identity and pending work. | `auto-archive`, `work-archive` |
| 26 | `workzone.int.test.ts:384–394` uses explicit fixture grants. The upgrade guide, schema migrations and authorization inventory cover old and current callers. | `authz`, `upgrade`, `work-session-coverage` |
| 27 | `work-zone-continuity.spec.ts:438–606` compares signed fixture effects with two views and SQL. The [handoff](../../../docs/workzone/session-core.md) describes downstream use. | `continuity`, `work-zone-continuity`. Full gate pending on current inputs. |

### Data-Flow Trace

| Rendered value | Source and path | Status |
| --- | --- | --- |
| Waiting prompts and actions | Locked prompt rows and queue revision → authorized detail → live reducer → queue panel | FLOWING |
| Answer and cursor | Signed offsets → stream checkpoints and final → snapshot plus cursor replay → event stream | FLOWING |
| Offline time, presence and Follow | Session timestamp, Redis membership and private follow row → current viewer’s detail and activity → header | FLOWING |
| Changes and History | Correlated host patch or filtered stream records → authorized response → fresh panel or matching transcript position | FLOWING |

### Historical review findings

The [review](10-REVIEW.md) predates all four fixes. No remaining blocker was reproduced in the scoped evidence.

| Finding | Implementation and regression |
| --- | --- |
| CR-01 | `use-live-session.ts:629–644` installs the current read before resuming at its actual sequence. The old test manually set a cursor. The revised browser case observes the subscription, another checkpoint and its final before reload. |
| CR-02 | `device/hub.ts:2295–2328` commits the receipt and queue transition together or rolls back on replacement. `device/command-replay.int.test.ts:162–218` reads both states independently and counts one successor command after duplicate refusal. |
| CR-03 | `device-link.ts:887` and `device/hub.ts:1687–1701` negotiate retained bounds. `service.ts:3850–3873` parks a missing runtime until committed replay. `checkpoint.int.test.ts:334–380` checks one answer, one completion and no extra launch. `device/resume.int.test.ts:411,449` covers invalid bounds and controlled restart. |
| CR-04 | `composer.tsx:393–442` clears only the submitted draft revision and file selection. Delayed ordinary and slash responses preserve later edits, including a return to identical text. |

### Behavioral Spot-Checks

Four independent Vitest invocations used `run --configLoader native --no-cache --maxWorkers 1` and the named test filter. Each selected one test and passed in under four seconds.

| Project and file | Named behavior | Result |
| --- | --- | --- |
| unit · `packages/realtime-client/src/client.test.ts:83` | One replacement snapshot per gap from the original subscriber | PASS |
| web · `apps/web/lib/use-live-session.test.ts:123` | Delta, checkpoint, replay and final converge in either order | PASS |
| web · same file, line 703 | A delayed row cannot reverse a newer queue revision | PASS |
| web · same file, line 779 | Offline time survives refresh and a stale online frame | PASS |

### Probe Execution and Evidence Boundaries

No shell probe was declared or discovered. Database, browser, compilation and full-suite runs were not repeated by this verifier. Local records were inspected separately from the summaries.

| Evidence | Result |
| --- | --- |
| Earlier 10-27 source `9a7b90a72857` | Verified the full log digest `32127d1b6582` and exit 0. All 14 typecheck tasks passed. Vitest recorded 25,718 passes and nine skips. The three browser reports share build digest `c4215fa9cdb5` and contain 16 application passes, three setups and 2,242 assertions. The continuity and recovery receipt records 15 passes. |
| Focused corrections | `roseTwoGreen` passed two selected regressions with 24 filtered out. `roseProbes2` passed 58/58 in six files. `roseTeamsTS` exited 0 across seven projects. These selections overlap. |
| Current `rose01` | Independently matched all 7,243 input hashes and reran the read-only `rose239Audit` on the original reports. Two replay and two usage tests × desktop and phone layouts plus one setup yield **9/9 passes, 993 assertions**, zero exclusions and zero retries. The first wrapper expected 11 and exited 1 after the browser returned 0. Both reports agree with the declaration lines. Results SHA-256 starts `3c0b363a7d36`, event log `d797cd6fe761`, build `f2092d2baeb3`. |

### Requirements Coverage

All 14 Phase 10 IDs occur in plan frontmatter. Plan 27 covers every row. WZ-02 and WZ-07 remain Phase 1 regression controls. No orphaned ID was found.

| Requirement | Other plans | Application result |
| --- | --- | --- |
| WZ-01 · lifecycle | 01–05, 15, 16, 25, 26 | SATISFIED |
| WZ-03 · templates and private refusal | 06–09, 12, 14, 15, 17, 19, 21–24, 26 | SATISFIED |
| WZ-04 · prompt provenance | 10–14, 26 | SATISFIED |
| WZ-05 · shared versioned queue | 01, 08, 11–14, 26 | SATISFIED |
| WZ-06 · delivery modes | 08, 13, 14, 26 | SATISFIED |
| WZ-08 · decisions and expiry | 11, 15, 26 | SATISFIED |
| WZ-09 · replay and live output | 18–20, 22, 24 | SATISFIED |
| WZ-10 · restricted Git changes | 17, 26 | SATISFIED |
| WZ-11 · activity | 23 | SATISFIED |
| WZ-12 · following and alerts | 21–23 | SATISFIED |
| WZ-13 · restart and wake | 01, 04, 16, 18, 20 | Local recovery passed. NEEDS HUMAN for physical wake. |
| WZ-14 · host consent | 02–05, 16, 26 | SATISFIED |
| WZ-15 · rename and archive | 25, 26 | SATISFIED |
| WZ-16 · searchable transcript | 24 | SATISFIED |

### Decision Coverage

No CONTEXT.md - nothing to check.

### Test Quality Audit

| Test files scanned | Linked requirements | Disabled | Circular | Strongest assertion |
| --- | --- | --- | --- | --- |
| API (70) | All 14 | 0 | 0 | Independent persisted outcomes under concurrent actions |
| Desktop and Local Runtime (9) | WZ-04, 06, 08–10, 13, 14 | 0 | 0 | Command counts, adapter results and replay order |
| Shared packages (13) | Contracts, isolation, upgrade and replay | 0 | 0 | Versioned values and state transitions |
| Web and browser support/specs (23) | Two-controller flow and visible controls | 0 | 0 | Matching views, cursors and ledger entries |

The Unix endpoint group runs conditionally on non-Windows platforms. Fixture writes supply inputs or synchronization signals. The original cursor-only test alone could not prove live delivery after resync. The revised browser case covers that sequence.

### Anti-Patterns Found

Across 258 distinct plan and summary paths there were no unresolved debt markers or user-visible empty implementations. The cleanup keyword in `claude-runtime.test.ts:2141` is test input.

### Human Verification Required

**Qualified desktop sleep and restart** · With two controllers, queue work while a decision is pending, sleep and wake the host, restart the app and reopen the session. Confirm the same ID, original offline time until reattachment, authorized decision state, queue order and one outcome per accepted turn. Record only transition order and counts. Plans 16 and 27 request the same comparison. A signed suspend simulation cannot establish native OS behavior.

### Gaps Summary

No application blocker found. The coordinator must still verify the corrected combined source before sign-off. Keep physical wake, installed and signed distribution, and any authorized live-provider qualification separate from the fixture evidence. Phases 11 and 12 do not replace the pending Phase 10 checks.
