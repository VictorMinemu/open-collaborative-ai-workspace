---
phase: 10-worksession-core
plan: "08"
subsystem: work-zone
tags: [permissions, prompts, steering, queue, postgres, device-link]
requires:
  - phase: 10-01
    provides: Signed peers, receipt order and delayed acknowledgements
  - phase: 10-04
    provides: Host consent and device-side admission checks
  - phase: 10-07
    provides: Session permissions, private denials and retained-reader notifications
provides:
  - Independent action decisions on Work Zone prompts and queued changes
  - Authorization of the active author and each controller before a signed send
  - Operation-bound positive fixtures alongside unchanged raw negative requests
affects: [10-09, 10-11, 10-12, 10-14]
tech-stack:
  added: []
  patterns:
    - The submission path and dispatcher share a locked readiness decision.
    - The hub removes the server-only binding before sending a frame.
key-files:
  created:
    - apps/api/src/modules/work-session/action-grains.int.test.ts
    - apps/api/src/modules/work-session/dispatch-authority.int.test.ts
  modified:
    - apps/api/src/modules/agent-channel/work-session-read.int.test.ts
    - apps/api/src/modules/agent-channel/work-session-taint.int.test.ts
    - apps/api/src/modules/device/hub.ts
    - apps/api/src/modules/work-session/bot-dispatch.int.test.ts
    - apps/api/src/modules/work-session/bot-sessions.ts
    - apps/api/src/modules/work-session/bot-start.int.test.ts
    - apps/api/src/modules/work-session/controller.ts
    - apps/api/src/modules/work-session/folder-admission.int.test.ts
    - apps/api/src/modules/work-session/host-grants.int.test.ts
    - apps/api/src/modules/work-session/permission-templates.int.test.ts
    - apps/api/src/modules/work-session/routes.ts
    - apps/api/src/modules/work-session/service.ts
    - apps/api/src/modules/work-session/slash.ts
    - apps/api/src/modules/work-session/start.int.test.ts
    - apps/api/src/modules/work-session/start.ts
    - apps/api/src/modules/work-session/steer.int.test.ts
    - apps/api/src/modules/work-session/steer.ts
    - apps/api/src/modules/work-session/turn-mode.int.test.ts
    - apps/api/src/testing-workzone.ts
    - packages/contracts/src/work-session.test.ts
    - packages/contracts/src/work-session.ts
    - packages/db/sql/post-migrate.sql
key-decisions:
  - An explicit queue request requires QUEUE even on an idle session.
  - A steering command uses the running execution grant and independent controller and author checks.
  - Keep uncertain sent commands available for their actual receipt.
requirements: [WZ-03, WZ-05, WZ-06]
requirements-completed: []
coverage:
  - id: D1
    description: Removing one action leaves the same request body and other rights intact.
    requirement: WZ-03
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/steer.int.test.ts#the same caller can submit with an exact grant and cannot queue without it"
        status: pass
  - id: D2
    description: Each waiting operation needs its own action.
    requirement: WZ-05
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/action-grains.int.test.ts#prompt alone cannot enqueue, reorder, cancel or steer"
        status: pass
  - id: D3
    description: Revocation before the write stops the pending command and releases a valid successor.
    requirement: WZ-03
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/dispatch-authority.int.test.ts#the author loses audience while hydration is paused"
        status: pass
  - id: D4
    description: The controller, prompt author and running author can be three different people.
    requirement: WZ-06
    verification:
      - kind: integration
        ref: "apps/api/src/modules/work-session/dispatch-authority.int.test.ts#a third controller can steer the current attempt without becoming its author"
        status: pass
      - kind: integration
        ref: "apps/api/src/modules/work-session/dispatch-authority.int.test.ts#the controller loses STEER while the target and author retain their own rights"
        status: pass
actuals:
  tokens: 24844
  tasks: 3
  commits: 0
duration: 44m 48s
completed: "2026-12-15"
status: complete
---

# Phase 10 Plan 08 — Prompt, queue and steering authority

**A member can submit an immediate turn with PROMPT. Waiting, changing the queue and steering require their own live rights, checked again before the device receives any work.**

## Delivery

Local execution ran from `2026-12-15T23:09:37Z` to `2026-12-15T23:54:25Z`. The 7,005 parent inputs matched graph-1007 at `67eeaa264dd8ca41db3a81d241c74aebf28940ed43fbc5c80a5aa54798050743`. Two test files are new and 22 files changed. The estimate uses 99,374 unified diff characters divided by four and rounded up.

| Inputs | Count | SHA-256 |
| --- | ---: | --- |
| Plan paths | 14 | `12d25975026a16cb2db41903cddcf4723874687275ede1db9f31d7144eb46d99` |
| Approved extra paths | 10 | `2814211b00a1084c40e980e6dd0be4dbefe394f936855e817f22bfd29b4d135d` |
| Combined source | 24 | `1ce74ac7cd32739c91ca5540f312bb881ae81fab24acada3d39ec640411f27e3` |
| Sorted source checksum file | 24 entries | `eda54e526a826a464cf8fad0d744cc20ae03579c6287602eb1c575057cd476d3` |

Each source digest covers sorted repository-relative paths as path, NUL, bytes and NUL. The checksum file stores each file digest, two spaces and its path. The summary has its own digest.

## Implementation

1. Positive requests capture the viewer, host, project and operation key once. They still travel through `TestClient.request`. Negative requests continue to use raw HTTP. Sam gets STEER only during the intended positive WR-07 case. The synthetic bot still acts as its sponsor with the original author identity and taint.
2. The session arbiter now accounts for earlier work, offline hosts, pending launch and turn receipts, and delayed skill or account preparation. First provisioning and immediate arrivals need VIEW and PROMPT. Waiting and explicit queueing add QUEUE. Text edits, movement and cancellation use QUEUE, REORDER_QUEUE and CANCEL with their prerequisites. Slash prompts share the same checks. Settings and running interrupts retain separate permissions.
3. The dispatcher rechecks the current author, editor, mover, steering controller, running author, sponsor and agent as applicable. It checks admission, payer, host generation, mode, policy, consent, MCP audience and private folder state before preparing private material and at the authenticated write. A failed unsent command loses its text, records the refusal and lets the next valid author proceed. A possibly delivered command stays parked for a real receipt. An existing private realtime notice invalidates retained readers’ controls after template or scoped policy changes.

## Verification

The executor used synthetic people, sponsored actors, signed test devices, disposable PostgreSQL and Redis, the shared database and compiler locks and one Vitest worker. Durations below exclude time waiting for the locks. Repeated selections overlap. All unfiltered groups run complete files. The first 23-path source digest was `dc0e825c4a4505205b80d3bbc3d0d40b02ba7cdcb2110bc0be322a53d10b03c4`. The last correction affected the permission template test setup and the order of prerequisites for queued PATCH and DELETE. The rerun covers all seven access files and the four direct mutation callers. All unit inputs were unchanged.

### Test-first evidence

| Task | Observation before correction | Check after correction |
| --- | --- | --- |
| 1 | The same-caller test failed in 14.45s. The name filter excluded 25 other cases. | All six tracer files passed 125/125 in 117.41s. An unchanged repeat passed 125/125 in 107.51s before expansion. The daemon passed 247/247 in 85.89s. |
| 2 | All four action tests failed in 25.97s. The explicit queue contract failed one of 48 tests in 417ms. | Action, slash and settings passed 41/41 in 55.14s. Contracts passed 48/48 in 480ms. The daemon passed 247/247 in 83.93s. |
| 2 caller controls | The original callers passed 124/125. Sponsored and host fixtures passed 29/67. One folder test still lacked the named action. | After the positive setups, 191/192 passed. Restoring the original first-input audit shape brought bot starts to 18/18 in 17.58s. All caller files ran again below. |
| 3 | Twelve held-send cases failed in 23.83s, with 20 other cases outside the filter. The two folder checks also failed in 21.33s. | The first run passed 80/81. A third-party controller was refused before the test could pause its send. |
| 3 controller | The refusal guard exposed the missing controller lookup. All four focused tests failed in 13.75s with six cases outside the filter. | The entire dispatch authority file passed 10/10 in 18.00s including the real third-party send, revoked controller, latest editor and mover, unrelated actor, ordinary caller and terminal checks. |

The first tracer manifest SHA-256 is `330ae31f76c6ba3f7318308de950e58c6ad76552062fc2672adf3aa27e846387`. The private reports retain the initial failing results and each later full selection. Three temporary diagnostic runs isolated the refusal to the consent lookup. Each selected the single controller case and filtered out the other six. Only the explicit refusal assertion remains.

### Regression selections

| Local report | Files | Passed | Skipped | Duration |
| --- | ---: | ---: | ---: | ---: |
| t3-required | 8 | 125/125 | 0 | 134.14s |
| t3-callers | 8 | 133/133 | 0 | 112.68s |
| t3-access before the correction | 7 | 83/85 | 0 | 99.17s |
| t3-unit | 7 | 810/810 | 0 | 111.85s |
| t3-corrected | 11 | 139/139 | 0 | 149.57s |

Both TypeScript checks passed. Biome passed on all 23 TypeScript files with 20 informational template string suggestions. The SQL change ran through the PostgreSQL test setup. The coordinator reported 160/160 passing database checks including catalog, isolation and upgrade against the earlier 23 paths. The final two changes did not alter the SQL. The coordinator owns the joint rerun.

### Reproduction

Run these commands at the repository root under the existing single-worker and shared lock policy. The first two groups include the six tracer files. The first group includes both subsequent automated gates. The TDD filters select the named assertions above before each implementation.

```sh
pnpm exec vitest run --project integration --maxWorkers 1 \
  apps/api/src/modules/work-session/dispatch-authority.int.test.ts \
  apps/api/src/modules/work-session/bot-dispatch.int.test.ts \
  apps/api/src/modules/work-session/turn-mode.int.test.ts \
  apps/api/src/modules/work-session/steer.int.test.ts \
  apps/api/src/modules/work-session/action-grains.int.test.ts \
  apps/api/src/modules/work-session/slash.int.test.ts \
  apps/api/src/modules/work-session/settings.int.test.ts \
  apps/api/src/modules/work-session/folder-admission.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 \
  apps/api/src/testing-workzone.int.test.ts \
  apps/api/src/modules/work-session/start.int.test.ts \
  apps/api/src/workzone.int.test.ts \
  apps/api/src/modules/work-session/bot-start.int.test.ts \
  apps/api/src/modules/agent-channel/work-session-read.int.test.ts \
  apps/api/src/modules/agent-channel/work-session-taint.int.test.ts \
  apps/api/src/modules/work-session/host-grants.int.test.ts \
  apps/api/src/modules/work-session/browser-approvals.int.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 \
  apps/api/src/modules/work-session/access.int.test.ts \
  apps/api/src/modules/work-session/backstop.int.test.ts \
  apps/api/src/modules/work-session/viewer-fields.int.test.ts \
  apps/api/src/realtime-reauth.int.test.ts \
  apps/api/src/modules/work-session/permission-templates.int.test.ts \
  apps/api/src/modules/work-session/participants.int.test.ts \
  apps/api/src/modules/work-session/denials.int.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 \
  packages/contracts/src/work-session.test.ts \
  packages/contracts/src/work-steer.test.ts \
  apps/local-runtime/src/git.test.ts \
  apps/local-runtime/src/claude/claude-runtime.test.ts \
  apps/local-runtime/src/codex/codex-runtime.test.ts \
  apps/local-runtime/src/daemon.test.ts \
  apps/local-runtime/src/device-link.test.ts
pnpm exec vitest run --project integration --maxWorkers 1 \
  apps/api/src/modules/work-session/permission-templates.int.test.ts \
  apps/api/src/modules/work-session/denials.int.test.ts \
  apps/api/src/modules/work-session/action-grains.int.test.ts \
  apps/api/src/modules/work-session/access.int.test.ts \
  apps/api/src/modules/work-session/backstop.int.test.ts \
  apps/api/src/modules/work-session/viewer-fields.int.test.ts \
  apps/api/src/realtime-reauth.int.test.ts \
  apps/api/src/modules/work-session/participants.int.test.ts \
  apps/api/src/modules/work-session/dispatch-authority.int.test.ts \
  apps/api/src/modules/work-session/slash.int.test.ts \
  apps/api/src/workzone.int.test.ts
pnpm --filter @ocw/api run typecheck
pnpm --filter @ocw/contracts run typecheck
pnpm exec biome check \
  apps/api/src/testing-workzone.ts \
  apps/api/src/modules/work-session/steer.int.test.ts \
  apps/api/src/modules/work-session/turn-mode.int.test.ts \
  apps/api/src/modules/work-session/bot-dispatch.int.test.ts \
  apps/api/src/modules/work-session/routes.ts \
  apps/api/src/modules/work-session/start.ts \
  apps/api/src/modules/work-session/controller.ts \
  apps/api/src/modules/work-session/slash.ts \
  apps/api/src/modules/work-session/action-grains.int.test.ts \
  apps/api/src/modules/work-session/service.ts \
  apps/api/src/modules/work-session/steer.ts \
  apps/api/src/modules/work-session/bot-sessions.ts \
  apps/api/src/modules/device/hub.ts \
  apps/api/src/modules/work-session/dispatch-authority.int.test.ts \
  packages/contracts/src/work-session.ts \
  packages/contracts/src/work-session.test.ts \
  apps/api/src/modules/work-session/start.int.test.ts \
  apps/api/src/modules/work-session/host-grants.int.test.ts \
  apps/api/src/modules/work-session/bot-start.int.test.ts \
  apps/api/src/modules/agent-channel/work-session-read.int.test.ts \
  apps/api/src/modules/agent-channel/work-session-taint.int.test.ts \
  apps/api/src/modules/work-session/folder-admission.int.test.ts \
  apps/api/src/modules/work-session/permission-templates.int.test.ts
```

## Deviations from plan

- [Rule 2] The public creation contract and its test add the optional literal `requestedMode: "queue"`. Absence keeps the ordinary decision. Other values are rejected. Plan 10-11 can extend this field. The operation key and version hints remain local to the positive fixture until their respective contracts exist.
- [Rule 3] Seven existing test files needed explicit positive grants. These are the start, host-grants, bot-start, permission-templates and folder-admission suites under work-session and the work-session-read and work-session-taint suites under agent-channel. The member without a template receives QUEUE and STEER only after its default assertions and immediate turn, then loses both grants. The original negative cases and role defaults remain intact. The slash and settings suites needed no edits.
- [Rule 1] Checking QUEUE first changed a viewer’s private denial and audit. The queued mutation now checks PROMPT before QUEUE, then checks the requested operation. Both original denial assertions are unchanged.
- [Rule 1] The previous database projection omitted a controller who was neither creator nor prompt author. The narrow addition to `packages/db/sql/post-migrate.sql` permits only a system transaction to recheck that controller against an outstanding steer or the latest successful edit or move on a live prompt. It preserves the original tenant, session, caller and host consent conditions.
- The existing realtime gateway already tells retained readers to refresh their controls before releasing buffered events. The access selection exercises this behavior on template changes, scoped denial and eventual removal of read access.

## Threat Flags

| Flag | File | Description |
| --- | --- | --- |
| Contract | `packages/contracts/src/work-session.ts` | Explicit queue intent adds a required action even at idle. |
| Database projection | `packages/db/sql/post-migrate.sql` | The system-only controller lookup returns the existing consent decision. It exposes no new row or decision to an ordinary viewer. |

## Handoff

A prior command without a verifiable execution binding cannot be newly delivered. If the device might already have received it, the server waits for a real outcome. A historical queue item with no evidence that it qualified as an immediate or initial turn needs QUEUE at dispatch.

WZ-03, WZ-05 and WZ-06 remain open for subsequent plans. The typed queue, version conflicts, operation-key receipts and final collaborative acceptance have their own gates. Browser and native qualification, joint database controls and `pnpm verify` on the exact integrated source remain with the coordinator. This isolated executor used no external services, made no installs and created no project commits or shared planning changes.

## Self-Check: PASSED

All 24 source files matched the two-space checksum manifest. The 7,005 original inputs matched the recorded parent hashes using the saved originals for modified files. No new stub, disabled test or unrun plan verification remains in this scope. The source and summary checksums are separate.
